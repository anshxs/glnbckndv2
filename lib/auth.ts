import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { supabaseAdmin } from './supabase';
import { serverCache } from './server-cache';

export interface AuthenticatedUser {
  id: string;
  email?: string;
  role?: string;
}

const AUTH_CACHE_MAX_TTL_MS = 300_000; // 5 minutes (still capped by JWT exp)
const authInFlight = new Map<string, Promise<AuthenticatedUser | null>>();

function getJwtExpMs(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payloadJson = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(payloadJson) as { exp?: number };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Fast-path local HS256 JWT verification when SUPABASE_JWT_SECRET is configured.
 * Drops auth check from ~300–1200ms HTTPS round-trip down to <0.1ms.
 * Returns null if secret is missing, alg is not HS256, or token fails verification.
 */
function verifySupabaseJwtLocally(token: string): AuthenticatedUser | null {
  const secret = process.env.SUPABASE_JWT_SECRET?.trim();
  if (!secret) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
      alg?: string;
    };
    if (header.alg !== 'HS256') return null;

    const expectedSig = createHmac('sha256', secret)
      .update(`${headerB64}.${payloadB64}`)
      .digest();
    const actualSig = Buffer.from(sigB64, 'base64url');
    if (expectedSig.length !== actualSig.length) return null;
    if (!timingSafeEqual(expectedSig, actualSig)) return null;

    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      sub?: string;
      email?: string;
      role?: string;
      exp?: number;
    };
    if (!payload.sub) return null;
    if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now() + 1000) {
      return null;
    }

    return {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
    };
  } catch {
    return null;
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Extracts and verifies Bearer token from the HTTP Authorization header.
 * Uses local HS256 verification when SUPABASE_JWT_SECRET is set, otherwise falls
 * back to Supabase Auth getUser() with a 5-minute in-memory cache (capped by JWT exp).
 */
export async function getAuthenticatedUser(req: Request): Promise<AuthenticatedUser | null> {
  const authHeader = req.headers.get('authorization') || req.headers.get('Authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.substring(7).trim();
  if (!token) {
    return null;
  }

  const cacheKey = `auth:${hashToken(token)}`;
  const cached = serverCache.get<AuthenticatedUser>(cacheKey);
  if (cached) {
    return cached;
  }

  const localUser = verifySupabaseJwtLocally(token);
  if (localUser) {
    const expMs = getJwtExpMs(token);
    const remainingMs =
      expMs !== null ? expMs - Date.now() - 1000 : AUTH_CACHE_MAX_TTL_MS;
    const ttlMs = Math.min(AUTH_CACHE_MAX_TTL_MS, remainingMs);
    if (ttlMs > 0) {
      serverCache.set(cacheKey, localUser, ttlMs);
    }
    return localUser;
  }

  const inflight = authInFlight.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const verifyPromise = (async (): Promise<AuthenticatedUser | null> => {
    try {
      const {
        data: { user },
        error,
      } = await supabaseAdmin.auth.getUser(token);

      if (error || !user) {
        return null;
      }

      const authUser: AuthenticatedUser = {
        id: user.id,
        email: user.email,
        role: user.role,
      };

      const expMs = getJwtExpMs(token);
      const remainingMs =
        expMs !== null ? expMs - Date.now() - 1000 : AUTH_CACHE_MAX_TTL_MS;
      const ttlMs = Math.min(AUTH_CACHE_MAX_TTL_MS, remainingMs);
      if (ttlMs > 0) {
        serverCache.set(cacheKey, authUser, ttlMs);
      }

      return authUser;
    } catch (err) {
      console.error('[Auth Error] Error verifying Supabase token:', err);
      return null;
    } finally {
      authInFlight.delete(cacheKey);
    }
  })();

  authInFlight.set(cacheKey, verifyPromise);
  return verifyPromise;
}

/**
 * Helper to require authentication. Returns user or throws a typed response error.
 */
export async function requireAuth(req: Request): Promise<AuthenticatedUser> {
  const user = await getAuthenticatedUser(req);
  if (!user) {
    throw new Error('UNAUTHORIZED');
  }
  return user;
}
