import { createHash } from 'crypto';
import { supabaseAdmin } from './supabase';
import { serverCache } from './server-cache';

export interface AuthenticatedUser {
  id: string;
  email?: string;
  role?: string;
}

const AUTH_CACHE_MAX_TTL_MS = 120_000; // 2 minutes (still capped by JWT exp)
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
