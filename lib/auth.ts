import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { supabaseAdmin } from './supabase';
import { serverCache } from './server-cache';

export interface AuthenticatedUser {
  id: string;
  email?: string;
  role?: string;
}

const AUTH_CACHE_MAX_TTL_MS = 10 * 60_000; // 10 minutes (still capped by JWT exp)
const authInFlight = new Map<string, Promise<AuthenticatedUser | null>>();

/**
 * Fast zero-network HS256 JWT verification when SUPABASE_JWT_SECRET is set.
 * Returns null if secret is missing, algorithm isn't HS256, or signature fails
 * so caller seamlessly falls back to Supabase Auth getUser().
 */
function verifyHs256JwtLocally(token: string): AuthenticatedUser | null {
  const secret = process.env.SUPABASE_JWT_SECRET?.trim();
  if (!secret) return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
      alg?: string;
    };
    if (header.alg !== 'HS256') return null;

    const expected = createHmac('sha256', secret)
      .update(`${parts[0]}.${parts[1]}`)
      .digest('base64url');
    const a = Buffer.from(parts[2], 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      sub?: string;
      email?: string;
      role?: string;
      exp?: number;
    };
    if (!payload.sub) return null;
    if (typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now()) {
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

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Extracts and verifies Bearer token from the HTTP Authorization header.
 * Uses Supabase Auth to validate the JWT and caches verified identities briefly
 * (up to 30s, never past token expiry) to eliminate repeated auth round-trips.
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

  // Zero-network fast path (~0.02ms) when SUPABASE_JWT_SECRET is configured
  const localUser = verifyHs256JwtLocally(token);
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
