import { createSign } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

interface ServiceAccountCreds {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

export interface FcmPayload {
  title: string;
  body: string;
  data?: Record<string, unknown>;
  imageUrl?: string;
  androidChannelId?: string;
  priority?: 'high' | 'normal';
}

interface CachedAccessToken {
  token: string;
  expiresAtMs: number;
}

const globalForFcm = globalThis as unknown as {
  __glennFcmTokenCache?: CachedAccessToken;
};

export function getFcmServiceAccount(): ServiceAccountCreds | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson) as {
        project_id?: string;
        client_email?: string;
        private_key?: string;
      };
      if (parsed.project_id && parsed.client_email && parsed.private_key) {
        return {
          projectId: parsed.project_id,
          clientEmail: parsed.client_email,
          privateKey: parsed.private_key.replace(/\\n/g, '\n'),
        };
      }
    } catch (err) {
      console.error('[FCM] Failed to parse FIREBASE_SERVICE_ACCOUNT_JSON:', err);
    }
  }

  const projectId = process.env.FIREBASE_PROJECT_ID?.trim() || '';
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim() || '';
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();

  if (!projectId || !clientEmail || !privateKey) {
    return null;
  }

  return { projectId, clientEmail, privateKey };
}

export function isFcmConfigured(): boolean {
  return getFcmServiceAccount() !== null;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function getFcmAccessToken(creds: ServiceAccountCreds): Promise<string> {
  const cached = globalForFcm.__glennFcmTokenCache;
  if (cached && Date.now() < cached.expiresAtMs - 60_000) {
    return cached.token;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claimSet = base64UrlEncode(
    JSON.stringify({
      iss: creds.clientEmail,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  );

  const signingInput = `${header}.${claimSet}`;
  const signer = createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(creds.privateKey));
  const assertion = `${signingInput}.${signature}`;

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString(),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as {
    access_token?: string;
    expires_in?: number;
    error_description?: string;
    error?: string;
  };

  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(
      tokenJson.error_description ||
        tokenJson.error ||
        `Google OAuth2 token error (${tokenRes.status})`,
    );
  }

  const expiresInMs = Number(tokenJson.expires_in ?? 3600) * 1000;
  globalForFcm.__glennFcmTokenCache = {
    token: tokenJson.access_token,
    expiresAtMs: Date.now() + expiresInMs,
  };

  return tokenJson.access_token;
}

function stringifyDataMap(data?: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!data) return out;
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

function buildFcmMessage(
  target: { token: string } | { topic: string },
  payload: FcmPayload,
) {
  const notifType = String(
    payload.data?.notification_type ?? payload.data?.type ?? '',
  ).toLowerCase();
  const isCallSignal =
    notifType === 'incoming_call' ||
    notifType === 'incoming_group_call' ||
    notifType === 'call_cancelled' ||
    notifType === 'call_ended';
  const callSessionId = String(
    payload.data?.call_session_id ?? payload.data?.session_id ?? '',
  ).trim();
  const isHighPriority = payload.priority !== 'normal';

  const stringData = stringifyDataMap({
    ...(payload.data ?? {}),
    title: payload.title,
    body: payload.body,
    ...(payload.imageUrl ? { big_picture: payload.imageUrl } : {}),
    ...(payload.androidChannelId
      ? { android_channel_id: payload.androidChannelId }
      : {}),
  });

  const androidConfig: Record<string, unknown> = {
    priority: isHighPriority ? 'HIGH' : 'NORMAL',
    // Prevent stale incoming calls from ringing minutes later when offline phones reconnect
    ...(isCallSignal ? { ttl: '45s' } : {}),
    ...(isCallSignal && callSessionId
      ? { collapse_key: `call_${callSessionId}` }
      : {}),
  };

  const apnsHeaders: Record<string, string> = {
    'apns-priority': isHighPriority ? '10' : '5',
    ...(isCallSignal
      ? { 'apns-expiration': String(Math.floor(Date.now() / 1000) + 45) }
      : {}),
  };

  const message: Record<string, unknown> = {
    ...target,
    data: stringData,
    android: androidConfig,
    apns: {
      headers: apnsHeaders,
      payload: {
        aps: {
          ...(payload.title || payload.body
            ? {
                alert: {
                  title: payload.title,
                  body: payload.body,
                },
                sound: 'default',
              }
            : { 'content-available': 1 }),
          'mutable-content': 1,
        },
      },
      ...(payload.imageUrl ? { fcm_options: { image: payload.imageUrl } } : {}),
    },
  };

  return { message };
}

export async function sendFcmToToken(
  token: string,
  payload: FcmPayload,
): Promise<{ ok: boolean; unregistered?: boolean; messageId?: string; error?: string }> {
  const creds = getFcmServiceAccount();
  if (!creds) {
    return { ok: false, error: 'FCM service account not configured' };
  }

  try {
    const accessToken = await getFcmAccessToken(creds);
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(creds.projectId)}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(buildFcmMessage({ token }, payload)),
      },
    );

    const json = (await res.json().catch(() => ({}))) as {
      name?: string;
      error?: { message?: string; status?: string; details?: Array<{ errorCode?: string }> };
    };

    if (!res.ok) {
      const errorCode = json.error?.details?.[0]?.errorCode || json.error?.status || '';
      const unregistered =
        errorCode === 'UNREGISTERED' ||
        json.error?.status === 'NOT_FOUND' ||
        (json.error?.message || '').toLowerCase().includes('not a valid fcm registration token');
      return {
        ok: false,
        unregistered,
        error: json.error?.message || `FCM HTTP ${res.status}`,
      };
    }

    return { ok: true, messageId: json.name };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'FCM send error',
    };
  }
}

export async function sendFcmToTopic(
  topic: string,
  payload: FcmPayload,
): Promise<{ ok: boolean; messageId?: string; error?: string }> {
  const creds = getFcmServiceAccount();
  if (!creds) {
    return { ok: false, error: 'FCM service account not configured' };
  }

  try {
    const accessToken = await getFcmAccessToken(creds);
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(creds.projectId)}/messages:send`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(buildFcmMessage({ topic }, payload)),
      },
    );

    const json = (await res.json().catch(() => ({}))) as {
      name?: string;
      error?: { message?: string };
    };

    if (!res.ok) {
      return {
        ok: false,
        error: json.error?.message || `FCM topic HTTP ${res.status}`,
      };
    }

    return { ok: true, messageId: json.name };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'FCM topic send error',
    };
  }
}

export async function sendFcmToUsers(
  supabaseAdmin: SupabaseClient,
  userIds: string[],
  payload: FcmPayload,
): Promise<{ sent: number; failed: number; totalTokens: number }> {
  const cleanIds = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
  if (cleanIds.length === 0 || !isFcmConfigured()) {
    return { sent: 0, failed: 0, totalTokens: 0 };
  }

  const { data: rows } = await supabaseAdmin
    .from('notifications')
    .select('user_id, fcm_token')
    .in('user_id', cleanIds)
    .eq('is_notifications_enabled', true)
    .not('fcm_token', 'is', null);

  const tokens = Array.from(
    new Set(
      (rows ?? [])
        .map((r) => String((r as { fcm_token?: string | null }).fcm_token || '').trim())
        .filter(Boolean),
    ),
  );

  if (tokens.length === 0) {
    return { sent: 0, failed: 0, totalTokens: 0 };
  }

  let sent = 0;
  let failed = 0;
  const staleTokens: string[] = [];

  for (let i = 0; i < tokens.length; i += 50) {
    const batch = tokens.slice(i, i + 50);
    const results = await Promise.all(batch.map((t) => sendFcmToToken(t, payload)));
    results.forEach((r, idx) => {
      if (r.ok) {
        sent++;
      } else {
        failed++;
        if (r.unregistered) {
          staleTokens.push(batch[idx]);
        }
      }
    });
  }

  if (staleTokens.length > 0) {
    await supabaseAdmin
      .from('notifications')
      .update({ fcm_token: null, updated_at: new Date().toISOString() })
      .in('fcm_token', staleTokens);
  }

  return { sent, failed, totalTokens: tokens.length };
}
