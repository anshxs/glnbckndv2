import crypto from 'crypto';
import { AccessToken } from 'livekit-server-sdk';
import { getAuthenticatedUser } from '@/lib/auth';
import {
  jsonError,
  jsonForbidden,
  jsonSuccess,
  jsonUnauthorized,
} from '@/lib/api-response';
import { supabaseAdmin } from '@/lib/supabase';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Per-user sliding window rate limiter (30 requests / 60s)
const userHits = new Map<string, number[]>();

function isRateLimited(userId: string): boolean {
  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (userHits.get(userId) || []).filter((t) => t > windowStart);
  if (timestamps.length >= 30) {
    userHits.set(userId, timestamps);
    return true;
  }
  timestamps.push(now);
  userHits.set(userId, timestamps);
  return false;
}

function verifyOptionalHmac(req: Request, rawBody: string): boolean {
  const secret = process.env.GLENN_REQUEST_HMAC_SECRET || '';
  if (!secret) return true;

  const ts = req.headers.get('x-glenn-timestamp');
  const sig = req.headers.get('x-glenn-signature');
  if (!ts || !sig) return false;

  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > 5 * 60_000) {
    return false;
  }

  const url = new URL(req.url);
  const payload = `${req.method}:${url.pathname}:${ts}:${rawBody}`;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  try {
    return crypto.timingSafeEqual(
      Buffer.from(sig, 'utf8'),
      Buffer.from(expected, 'utf8')
    );
  } catch {
    return false;
  }
}

export async function POST(req: Request) {
  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      return jsonUnauthorized();
    }

    if (isRateLimited(user.id)) {
      return jsonError('Too many call token requests. Slow down.', 429);
    }

    const rawBody = await req.text();
    if (rawBody.length > 16_384) {
      return jsonError('Request body too large.', 413);
    }

    if (!verifyOptionalHmac(req, rawBody)) {
      return jsonForbidden('Invalid request signature.');
    }

    const livekitUrl = process.env.LIVEKIT_URL || '';
    const livekitApiKey = process.env.LIVEKIT_API_KEY || '';
    const livekitApiSecret = process.env.LIVEKIT_API_SECRET || '';

    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
      return jsonError('LiveKit is not configured on the server.', 503);
    }

    let body: Record<string, unknown>;
    try {
      body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      return jsonError('Invalid JSON body.', 400);
    }

    const scope = String(body.scope || '').trim();
    const targetId = String(body.targetId || '').trim();
    const callSessionId = body.callSessionId ? String(body.callSessionId).trim() : '';
    const callType = body.callType === 'video' ? 'video' : 'audio';

    if (scope !== 'dm' && scope !== 'group') {
      return jsonError('Invalid call scope.', 400);
    }
    if (!UUID_REGEX.test(targetId)) {
      return jsonError('Invalid targetId.', 400);
    }

    let roomName: string;
    if (callSessionId && UUID_REGEX.test(callSessionId)) {
      const { data: sessionRow, error: sessErr } = await supabaseAdmin
        .from('call_sessions')
        .select('id, room_name, caller_id, callee_id, invited_user_ids, status')
        .eq('id', callSessionId)
        .maybeSingle();

      if (sessErr || !sessionRow) {
        return jsonError('Call session not found.', 404);
      }
      if (['ended', 'missed', 'declined'].includes(String(sessionRow.status))) {
        return jsonError('Call has already ended.', 410);
      }
      const invited = Array.isArray(sessionRow.invited_user_ids)
        ? sessionRow.invited_user_ids.map(String)
        : [];
      const isAllowed =
        sessionRow.caller_id === user.id ||
        sessionRow.callee_id === user.id ||
        invited.includes(user.id);
      if (!isAllowed) {
        return jsonForbidden('Not a participant in this call.');
      }
      roomName = String(sessionRow.room_name);
    } else if (scope === 'dm') {
      if (targetId === user.id) {
        return jsonError('Cannot call yourself.', 400);
      }

      const { data: blockedRows, error: blockErr } = await supabaseAdmin
        .from('blocked_users')
        .select('blocker_id')
        .or(
          `and(blocker_id.eq.${user.id},blocked_id.eq.${targetId}),and(blocker_id.eq.${targetId},blocked_id.eq.${user.id})`
        )
        .limit(1);

      if (blockErr) {
        return jsonError('Could not verify block status.', 500);
      }
      if (blockedRows && blockedRows.length > 0) {
        return jsonForbidden('Call blocked between users.');
      }

      const sorted = [user.id, targetId].sort();
      roomName = `dm_${sorted[0]}_${sorted[1]}`;
    } else {
      const { data: membership, error: memberErr } = await supabaseAdmin
        .from('chat_group_members')
        .select('user_id')
        .eq('group_id', targetId)
        .eq('user_id', user.id)
        .maybeSingle();

      if (memberErr) {
        return jsonError('Could not verify group membership.', 500);
      }
      if (!membership) {
        return jsonForbidden('Not a member of this group.');
      }

      roomName = `group_${targetId}`;
    }

    const { data: profile } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('name, username, avatarurl')
      .eq('id', user.id)
      .maybeSingle();

    const displayName =
      (profile?.name && String(profile.name).trim()) ||
      (profile?.username && String(profile.username).trim()) ||
      'Glenn User';

    const ttl = Math.min(
      7200,
      Math.max(300, Number(process.env.CALL_TOKEN_TTL_SECONDS || 3600))
    );

    const at = new AccessToken(livekitApiKey, livekitApiSecret, {
      identity: user.id,
      name: displayName,
      ttl,
      metadata: JSON.stringify({
        username: profile?.username || '',
        avatarUrl: profile?.avatarurl || '',
        callType,
        scope,
      }),
    });

    at.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true,
      canPublishData: true,
    });

    const token = await at.toJwt();

    return jsonSuccess({
      url: livekitUrl,
      token,
      roomName,
      participantIdentity: user.id,
      callType,
      scope,
    });
  } catch (err) {
    console.error('[POST /api/calls/token] Error:', err);
    return jsonError('Failed to mint call token.', 500);
  }
}
