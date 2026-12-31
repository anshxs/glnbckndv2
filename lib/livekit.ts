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
const HEALTH_TRANSIENT_COOLDOWN_MS = 60_000;
const HEALTH_QUOTA_COOLDOWN_MS = 15 * 60_000;
const ROOM_PIN_TTL_MS = 4 * 60 * 60_000;
const PROBE_TIMEOUT_MS = 4_000;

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
 * Loads all configured LiveKit credentials from ENV (deduplicated by url + apiKey):
 *
 * 1. Comma-separated lists (primary):
 *    `LIVEKIT_URLS=wss://proj1.livekit.cloud,wss://proj2.livekit.cloud`
 *    `LIVEKIT_API_KEYS=APIkey1,APIkey2`
 *    `LIVEKIT_API_SECRETS=secret1,secret2`
 *    (If `LIVEKIT_URLS` has 1 URL or is omitted, it falls back to that URL / `LIVEKIT_URL`.)
 * 2. Legacy single vars (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`).
 */
export function loadLiveKitCredentials(): LiveKitCredential[] {
  const splitCsv = (raw: string | undefined): string[] =>
    (raw || '')
      .split(',')
      .map((s) => s.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);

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

  // 1. Comma-separated LIVEKIT_URLS / LIVEKIT_API_KEYS / LIVEKIT_API_SECRETS
  const urls = splitCsv(process.env.LIVEKIT_URLS);
  const keys = splitCsv(process.env.LIVEKIT_API_KEYS);
  const secrets = splitCsv(process.env.LIVEKIT_API_SECRETS);

  if (keys.length > 0 || secrets.length > 0) {
    if (keys.length !== secrets.length) {
      console.warn(
        `[livekit] Mismatched counts: LIVEKIT_API_KEYS (${keys.length}) vs LIVEKIT_API_SECRETS (${secrets.length}).`,
      );
    }
    if (urls.length > 1 && urls.length !== Math.min(keys.length, secrets.length)) {
      console.warn(
        `[livekit] Mismatched counts: LIVEKIT_URLS (${urls.length}) vs keys (${Math.min(keys.length, secrets.length)}).`,
      );
    }
    const count = Math.min(keys.length, secrets.length);
    for (let i = 0; i < count; i++) {
      const rawUrl = urls.length === 1 ? urls[0] : urls[i];
      pushCred(`pool_${i + 1}`, rawUrl, keys[i], secrets[i]);
    }
  }

  // 2. Legacy single LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET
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

  try {
    // 1. Validate API key/secret & control-plane reachability.
    const rs = createRoomService(cred);
    await Promise.race([
      rs.listRooms(['__glenn_health_probe__']),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('probe timeout')), PROBE_TIMEOUT_MS),
      ),
    ]);

    // 2. Validate RTC signaling admission via /rtc/validate.
    // On LiveKit Cloud, listRooms() still returns 200 OK even when the project
    // has hit its monthly connection minutes cap — only /rtc/validate returns
    // HTTP 429 ("connection minutes limit exceeded") without consuming minutes.
    const probeToken = await mintLiveKitToken({
      credential: cred,
      roomName: '__glenn_health_probe__',
      identity: '__glenn_probe__',
      name: 'probe',
      ttlSeconds: 30,
      metadata: {},
    });
    const validateUrl = `${cred.httpUrl}/rtc/validate?access_token=${encodeURIComponent(probeToken)}&auto_subscribe=0&protocol=15`;
    const validateRes = await fetch(validateUrl, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });

    // Older self-hosted LiveKit builds may return 404 for /rtc/validate.
    if (!validateRes.ok && validateRes.status !== 404) {
      const errBody = await validateRes.text().catch(() => '');
      const detail = `rtc/validate HTTP ${validateRes.status}${errBody ? `: ${errBody.slice(0, 200)}` : ''}`;
      markLiveKitCredentialFailure(cred, new Error(detail));
      return false;
    }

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

  // Single-key path still pins directly without extra probe latency.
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

  // Fallback: never hard-fail all voice rooms if probes only hit transient timeouts/5xx.
  console.warn(
    `[livekit] All ${creds.length} credential probes failed for "${roomName}"; falling back to first configured credential "${creds[0].label}".`,
  );
  return creds[0];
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
