import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const pending = searchParams.get('pending') === 'true';
  const sessionId = searchParams.get('sessionId')?.trim();

  if (pending) {
    const cutoff = new Date(Date.now() - 45_000).toISOString();
    const { data, error } = await supabaseAdmin
      .from('call_sessions')
      .select('*')
      .eq('callee_id', auth.user.id)
      .eq('status', 'ringing')
      .gte('created_at', cutoff)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to check pending calls', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, data: data ?? null });
  }

  if (sessionId) {
    const { data: session, error } = await supabaseAdmin
      .from('call_sessions')
      .select('*')
      .eq('id', sessionId)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load call session', message: error.message },
        { status: 500 },
      );
    }

    if (!session) {
      return NextResponse.json({ ok: true, data: null });
    }

    const includeDetails = searchParams.get('details') === 'true';
    if (!includeDetails) {
      return NextResponse.json({ ok: true, data: { session } });
    }

    const callerId = session.caller_id?.toString();
    const groupId = session.group_id?.toString();

    const [callerRes, groupRes] = await Promise.all([
      callerId
        ? supabaseAdmin
            .from('sensitive_userdata')
            .select('name, username, avatarurl')
            .eq('id', callerId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      groupId
        ? supabaseAdmin
            .from('chat_groups')
            .select('name, avatar_url')
            .eq('id', groupId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
    ]);

    return NextResponse.json({
      ok: true,
      data: {
        session,
        callerProfile: callerRes.data ?? null,
        group: groupRes.data ?? null,
      },
    });
  }

  return NextResponse.json(
    { error: 'Missing query parameter (pending=true or sessionId)' },
    { status: 400 },
  );
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    sessionId?: string;
    inviteeId?: string;
    roomName?: string;
    scope?: string;
    callType?: string;
    targetId?: string;
  }>(request);

  if (body.action === 'invite') {
    const sessionId = body.sessionId?.trim();
    const inviteeId = body.inviteeId?.trim();
    if (!sessionId || !inviteeId) {
      return NextResponse.json(
        { error: 'sessionId and inviteeId are required' },
        { status: 400 },
      );
    }

    const { data, error } = await supabaseAdmin.rpc('invite_user_to_call', {
      p_session_id: sessionId,
      p_invitee_id: inviteeId,
    });

    if (error) {
      return NextResponse.json(
        { error: 'Failed to invite user', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, invited: data === true });
  }

  const roomName = body.roomName?.trim();
  const scope = body.scope?.trim();
  const callType = body.callType?.trim() || 'audio';
  const targetId = body.targetId?.trim();

  if (!roomName || !scope || !targetId) {
    return NextResponse.json(
      { error: 'roomName, scope, and targetId are required' },
      { status: 400 },
    );
  }

  const insertPayload: Record<string, unknown> = {
    room_name: roomName,
    scope,
    call_type: callType,
    caller_id: auth.user.id,
    status: scope === 'group' ? 'active' : 'ringing',
  };
  if (scope === 'dm') insertPayload.callee_id = targetId;
  if (scope === 'group') insertPayload.group_id = targetId;

  const { data, error } = await supabaseAdmin
    .from('call_sessions')
    .insert(insertPayload)
    .select()
    .single();

  if (error) {
    console.error('[api-v2/calls/sessions] POST failed:', error);
    return NextResponse.json(
      { error: 'Failed to create call session', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data });
}
