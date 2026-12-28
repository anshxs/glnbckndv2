import { RoomServiceClient } from 'livekit-server-sdk';
import { after, NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { sendFcmToUsers } from '@/lib/fcm';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ALLOWED_STATUSES = new Set(['ringing', 'active', 'declined', 'ended', 'missed']);
const TERMINAL_STATUSES = new Set(['declined', 'ended', 'missed']);

function getRoomServiceClient(): RoomServiceClient | null {
  const livekitUrl = process.env.LIVEKIT_URL || '';
  const livekitApiKey = process.env.LIVEKIT_API_KEY || '';
  const livekitApiSecret = process.env.LIVEKIT_API_SECRET || '';
  if (!livekitUrl || !livekitApiKey || !livekitApiSecret) return null;
  const httpUrl = livekitUrl
    .replace(/^wss:\/\//, 'https://')
    .replace(/^ws:\/\//, 'http://');
  return new RoomServiceClient(httpUrl, livekitApiKey, livekitApiSecret);
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { id } = await context.params;
  const sessionId = id?.trim();
  if (!sessionId) {
    return NextResponse.json({ error: 'Missing session id' }, { status: 400 });
  }

  const body = await readJsonBody<{ status?: string }>(request);
  const status = body.status?.trim();
  if (!status || !ALLOWED_STATUSES.has(status)) {
    return NextResponse.json({ error: 'Invalid status' }, { status: 400 });
  }

  const isTerminal = TERMINAL_STATUSES.has(status);
  const updatePayload: Record<string, unknown> = { status };
  if (isTerminal) {
    updatePayload.ended_at = new Date().toISOString();
  }

  const { data, error } = await supabaseAdmin
    .from('call_sessions')
    .update(updatePayload)
    .eq('id', sessionId)
    .select()
    .maybeSingle();

  if (error) {
    console.error('[api-v2/calls/sessions/[id]] PATCH failed:', error);
    return NextResponse.json(
      { error: 'Failed to update call session', message: error.message },
      { status: 500 },
    );
  }

  // Immediately kick the other participant from LiveKit SFU & dismiss ringing UI via FCM
  if (data && isTerminal && data.scope === 'dm') {
    const roomName = data.room_name ? String(data.room_name) : '';
    const peerIds = [data.caller_id, data.callee_id]
      .map((v) => (v ? String(v) : ''))
      .filter((uid) => uid && uid !== auth.user.id);

    after(async () => {
      const tasks: Array<Promise<unknown>> = [];

      if (roomName) {
        const roomService = getRoomServiceClient();
        if (roomService) {
          tasks.push(
            Promise.race([
              roomService.deleteRoom(roomName),
              new Promise((_, reject) =>
                setTimeout(() => reject(new Error('timeout')), 2000),
              ),
            ]).catch(() => {}),
          );
        }
      }

      if (peerIds.length > 0) {
        tasks.push(
          sendFcmToUsers(supabaseAdmin, peerIds, {
            title: '',
            body: '',
            priority: 'high',
            data: {
              notification_type: 'call_cancelled',
              type: 'call_cancelled',
              call_session_id: sessionId,
              status,
            },
          }).catch(() => {}),
        );
      }

      await Promise.allSettled(tasks);
    });
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}
