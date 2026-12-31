import crypto from 'crypto';
import { AccessToken, RoomServiceClient } from 'livekit-server-sdk';

import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export interface LiveKitCredential {
  id: string;
  label: string;
  wsUrl: string;
  httpUrl: string;
  apiKey: string;
  apiSecret: string;
}

const HEALTH_OK_TTL_MS = 60_000;
const HEALTH_TRANSIENT_COOLDOWN_MS = 3 * 60_000;
const HEALTH_QUOTA_COOLDOWN_MS = 15 * 60_000;
const ROOM_PIN_TTL_MS = 4 * 60 * 60_000;
const PROBE_TIMEOUT_MS = 2_000;

const globalForLiveKit = globalThis as unknown as {
  __glennLiveKitRrIndex?: number;
  __glennLiveKitRoutesTableMissing?: boolean;
};

function normalizeWsUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (trimmed.startsWith('https://')) return `wss://${trimmed.slice(8)}`;
  if (trimmed.startsWith('http://')) return `ws://${trimmed.slice(7)}`;
  if (trimmed.startsWith('wss://') || trimmed.startsWith('ws://')) return trimmed;
  return `wss://${trimmed}`;
}

function toHttpUrl(wsUrl: string): string {
  return wsUrl.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://');
}

function makeCredId(wsUrl: string, apiKey: string): string {
  return crypto
    .createHash('sha256')
    .update(`${wsUrl}|${apiKey}`)
    .digest('hex')
    .slice(0, 12);
}

/**
 * Loads all configured LiveKit credentials from ENV.
 * Supports all 3 formats simultaneously (deduplicated by url + apiKey):
 *
 * 1. `LIVEKIT_CREDENTIALS` — JSON array:
 *    `[{"url":"wss://a.livekit.cloud","apiKey":"...","apiSecret":"..."}, ...]`
 * 2. Numbered vars (`LIVEKIT_URL_1`, `LIVEKIT_API_KEY_1`, `LIVEKIT_API_SECRET_1`, `_2`, ...):
 *    `LIVEKIT_URL_N` is optional and falls back to `LIVEKIT_URL`.
 * 3. Legacy single vars (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`).
 */
export function loadLiveKitCredentials(): LiveKitCredential[] {
  const defaultUrl = normalizeWsUrl(process.env.LIVEKIT_URL || '');
  const list: LiveKitCredential[] = [];
  const seen = new Set<string>();

  const pushCred = (
    label: string,
    rawUrl: string | undefined,
    rawKey: string | undefined,
    rawSecret: string | undefined,
  ) => {
    const wsUrl = normalizeWsUrl(rawUrl || '') || defaultUrl;
    const apiKey = (rawKey || '').trim();
    const apiSecret = (rawSecret || '').trim();
    if (!wsUrl || !apiKey || !apiSecret) return;
    const id = makeCredId(wsUrl, apiKey);
    if (seen.has(id)) return;
    seen.add(id);
    list.push({
      id,
      label,
      wsUrl,
      httpUrl: toHttpUrl(wsUrl),
      apiKey,
      apiSecret,
    });
  };

  // 1. JSON array in LIVEKIT_CREDENTIALS
  const rawJson = (process.env.LIVEKIT_CREDENTIALS || '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        parsed.forEach((entry, idx) => {
          if (!entry || typeof entry !== 'object') return;
          const obj = entry as Record<string, unknown>;
          const url = String(obj.url ?? obj.wsUrl ?? obj.host ?? '').trim();
          const key = String(obj.apiKey ?? obj.api_key ?? obj.key ?? '').trim();
          const secret = String(
            obj.apiSecret ?? obj.api_secret ?? obj.secret ?? '',
          ).trim();
          const label = String(obj.label ?? obj.name ?? `json_${idx + 1}`).trim();
          pushCred(label, url, key, secret);
        });
      }
    } catch (err) {
      console.error('[livekit] Failed to parse LIVEKIT_CREDENTIALS JSON:', err);
    }
  }

  // 2. Numbered env vars: LIVEKIT_API_KEY_1, LIVEKIT_API_KEY_2, ... (sorted numerically)
  const numberedIndices = new Set<number>();
  for (const key of Object.keys(process.env)) {
    const match = key.match(/^LIVEKIT_API_KEY_(\d+)$/);
    if (match) {
      numberedIndices.add(Number(match[1]));
    }
  }
  const sortedIndices = Array.from(numberedIndices).sort((a, b) => a - b);
  for (const idx of sortedIndices) {
    pushCred(
      `env_${idx}`,
      process.env[`LIVEKIT_URL_${idx}`],
      process.env[`LIVEKIT_API_KEY_${idx}`],
      process.env[`LIVEKIT_API_SECRET_${idx}`],
    );
  }

  // 3. Legacy single LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET
  pushCred(
    'default',
    process.env.LIVEKIT_URL,
    process.env.LIVEKIT_API_KEY,
    process.env.LIVEKIT_API_SECRET,
  );

  return list;
}

export function hasLiveKitConfigured(): boolean {
  return loadLiveKitCredentials().length > 0;
}

function createRoomService(cred: LiveKitCredential): RoomServiceClient {
  return new RoomServiceClient(cred.httpUrl, cred.apiKey, cred.apiSecret);
}

function healthCacheKey(credId: string): string {
  return `livekit_health:${credId}`;
}

function pinCacheKey(roomName: string): string {
  return `livekit_room_pin:${roomName}`;
}

function isPermanentOrQuotaError(err: unknown): boolean {
  const obj = (err && typeof err === 'object' ? err : {}) as {
    status?: number;
    statusCode?: number;
    code?: string | number;
    message?: string;
  };
  const status = Number(obj.status ?? obj.statusCode ?? 0);
  if (status === 401 || status === 403 || status === 429) return true;
  const text = `${obj.code ?? ''} ${obj.message ?? String(err ?? '')}`.toLowerCase();
  return (
    text.includes('quota') ||
    text.includes('limit') ||
    text.includes('exceeded') ||
    text.includes('resource_exhausted') ||
    text.includes('unauthorized') ||
    text.includes('forbidden') ||
    text.includes('suspended') ||
    text.includes('disabled') ||
    text.includes('invalid api key') ||
    text.includes('permission') ||
    text.includes('429') ||
    text.includes('401') ||
    text.includes('403')
  );
}

function isRoomNotFoundError(err: unknown): boolean {
  const obj = (err && typeof err === 'object' ? err : {}) as {
    status?: number;
    statusCode?: number;
    code?: string | number;
    message?: string;
  };
  const status = Number(obj.status ?? obj.statusCode ?? 0);
  if (status === 404) return true;
  const text = `${obj.code ?? ''} ${obj.message ?? String(err ?? '')}`.toLowerCase();
  return (
    text.includes('does not exist') ||
    text.includes('not_found') ||
    text.includes('room not found') ||
    text.includes('404')
  );
}

export function markLiveKitCredentialFailure(
  cred: LiveKitCredential,
  err: unknown,
): void {
  if (isRoomNotFoundError(err)) return;
  const isQuota = isPermanentOrQuotaError(err);
  const ttl = isQuota ? HEALTH_QUOTA_COOLDOWN_MS : HEALTH_TRANSIENT_COOLDOWN_MS;
  serverCache.set(healthCacheKey(cred.id), false, ttl);
  console.warn(
    `[livekit] Marking credential "${cred.label}" (${cred.id}) unavailable for ${Math.round(ttl / 60_000)}m:`,
    err instanceof Error ? err.message : String(err),
  );
}

export function markLiveKitCredentialHealthy(cred: LiveKitCredential): void {
  serverCache.set(healthCacheKey(cred.id), true, HEALTH_OK_TTL_MS);
}

async function probeCredential(
  cred: LiveKitCredential,
  ignoreCache = false,
): Promise<boolean> {
  if (!ignoreCache) {
    const cached = serverCache.get<boolean>(healthCacheKey(cred.id));
    if (cached !== undefined) return cached;
  }

  // When only 1 credential is configured, skip network probe unless forced.
  const rs = createRoomService(cred);
  try {
    await Promise.race([
      rs.listRooms(['__glenn_health_probe__']),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('probe timeout')), PROBE_TIMEOUT_MS),
      ),
    ]);
    markLiveKitCredentialHealthy(cred);
    return true;
  } catch (err) {
    markLiveKitCredentialFailure(cred, err);
    return false;
  }
}

async function getPinnedCredentialId(roomName: string): Promise<string | null> {
  if (!roomName) return null;
  const cached = serverCache.get<string>(pinCacheKey(roomName));
  if (cached) return cached;

  if (globalForLiveKit.__glennLiveKitRoutesTableMissing) return null;
  try {
    const { data, error } = await supabaseAdmin
      .from('livekit_room_routes')
      .select('credential_id, expires_at')
      .eq('room_name', roomName)
      .maybeSingle();
    if (error) {
      if (error.code === '42P01') {
        globalForLiveKit.__glennLiveKitRoutesTableMissing = true;
      }
      return null;
    }
    if (!data?.credential_id) return null;
    const expMs = data.expires_at ? new Date(String(data.expires_at)).getTime() : 0;
    if (expMs > 0 && expMs <= Date.now()) return null;
    const id = String(data.credential_id);
    serverCache.set(pinCacheKey(roomName), id, ROOM_PIN_TTL_MS);
    return id;
  } catch {
    return null;
  }
}

async function pinCredentialForRoom(
  roomName: string,
  credId: string,
): Promise<void> {
  if (!roomName || !credId) return;
  serverCache.set(pinCacheKey(roomName), credId, ROOM_PIN_TTL_MS);

  if (globalForLiveKit.__glennLiveKitRoutesTableMissing) return;
  try {
    const expiresAt = new Date(Date.now() + ROOM_PIN_TTL_MS).toISOString();
    const { error } = await supabaseAdmin
      .from('livekit_room_routes')
      .upsert(
        {
          room_name: roomName,
          credential_id: credId,
          expires_at: expiresAt,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'room_name' },
      );
    if (error && error.code === '42P01') {
      globalForLiveKit.__glennLiveKitRoutesTableMissing = true;
    }
  } catch {
    // Non-fatal: in-memory pin still keeps single-instance routing consistent.
  }
}

/**
 * Selects an available LiveKit credential for `roomName`:
 * - Reuses the room's pinned credential if still configured and healthy
 *   (so every participant in the same room connects to the same LiveKit project).
 * - Otherwise rotates round-robin across configured credentials, probing availability
 *   and skipping any unavailable/quota-exceeded/unreachable key.
 * - If every cached state is unavailable, force-probes once before giving up.
 */
export async function resolveLiveKitForRoom(
  roomName: string,
): Promise<LiveKitCredential | null> {
  const creds = loadLiveKitCredentials();
  if (creds.length === 0) return null;

  // Fast path: only 1 key configured.
  if (creds.length === 1) {
    await pinCredentialForRoom(roomName, creds[0].id);
    return creds[0];
  }

  // 1. Try existing room pin first so participants never split across projects.
  const pinnedId = await getPinnedCredentialId(roomName);
  if (pinnedId) {
    const pinned = creds.find((c) => c.id === pinnedId);
    if (pinned) {
      const ok = await probeCredential(pinned);
      if (ok) return pinned;
    }
  }

  // 2. Round-robin scan across all configured keys.
  const startIdx = (globalForLiveKit.__glennLiveKitRrIndex ?? 0) % creds.length;
  for (let offset = 0; offset < creds.length; offset++) {
    const idx = (startIdx + offset) % creds.length;
    const candidate = creds[idx];
    if (candidate.id === pinnedId) continue; // Already failed above
    const ok = await probeCredential(candidate);
    if (ok) {
      globalForLiveKit.__glennLiveKitRrIndex = (idx + 1) % creds.length;
      await pinCredentialForRoom(roomName, candidate.id);
      return candidate;
    }
  }

  // 3. All cached-unhealthy: force-probe once in case a key recovered.
  for (let offset = 0; offset < creds.length; offset++) {
    const idx = (startIdx + offset) % creds.length;
    const candidate = creds[idx];
    const ok = await probeCredential(candidate, true);
    if (ok) {
      globalForLiveKit.__glennLiveKitRrIndex = (idx + 1) % creds.length;
      await pinCredentialForRoom(roomName, candidate.id);
      return candidate;
    }
  }

  return null;
}

export async function mintLiveKitToken(args: {
  credential: LiveKitCredential;
  roomName: string;
  identity: string;
  name: string;
  ttlSeconds: number;
  metadata: Record<string, unknown>;
}): Promise<string> {
  const at = new AccessToken(args.credential.apiKey, args.credential.apiSecret, {
    identity: args.identity,
    name: args.name,
    ttl: args.ttlSeconds,
    metadata: JSON.stringify(args.metadata),
  });
  at.addGrant({
    roomJoin: true,
    room: args.roomName,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  });
  return at.toJwt();
}

export async function listLiveKitParticipants(
  roomName: string,
  timeoutMs = 1_200,
): Promise<Awaited<ReturnType<RoomServiceClient['listParticipants']>>> {
  const creds = loadLiveKitCredentials();
  if (creds.length === 0) return [];

  const pinnedId = await getPinnedCredentialId(roomName);
  const targetCred =
    (pinnedId ? creds.find((c) => c.id === pinnedId) : null) ??
    creds.find((c) => serverCache.get<boolean>(healthCacheKey(c.id)) !== false) ??
    creds[0];

  const rs = createRoomService(targetCred);
  try {
    const list = await Promise.race([
      rs.listParticipants(roomName),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('timeout')), timeoutMs),
      ),
    ]);
    markLiveKitCredentialHealthy(targetCred);
    return list ?? [];
  } catch (err) {
    if (!isRoomNotFoundError(err)) {
      markLiveKitCredentialFailure(targetCred, err);
    }
    return [];
  }
}

export async function deleteLiveKitRoom(
  roomName: string,
  timeoutMs = 2_000,
): Promise<void> {
  const creds = loadLiveKitCredentials();
  if (creds.length === 0 || !roomName) return;

  const pinnedId = await getPinnedCredentialId(roomName);
  const ordered = pinnedId
    ? creds.filter((c) => c.id === pinnedId)
    : creds.filter((c) => serverCache.get<boolean>(healthCacheKey(c.id)) !== false);

  const targets = ordered.length > 0 ? ordered : creds;
  await Promise.allSettled(
    targets.map(async (cred) => {
      const rs = createRoomService(cred);
      try {
        await Promise.race([
          rs.deleteRoom(roomName),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('timeout')), timeoutMs),
          ),
        ]);
      } catch (err) {
        if (!isRoomNotFoundError(err)) {
          markLiveKitCredentialFailure(cred, err);
        }
      }
    }),
  );
}
