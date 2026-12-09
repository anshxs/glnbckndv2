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
  const targetUserId = searchParams.get('userId')?.trim() || auth.user.id;
  const type = searchParams.get('type')?.trim() || 'self';

  if (type === 'player_id') {
    const { data, error } = await supabaseAdmin
      .from('notifications')
      .select('onesignal_player_id')
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load player ID', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({
      ok: true,
      playerId: data?.onesignal_player_id ?? null,
    });
  }

  const { data, error } = await supabaseAdmin
    .from('notifications')
    .select('onesignal_player_id, is_notifications_enabled')
    .eq('user_id', auth.user.id)
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load notification settings', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    playerId: data?.onesignal_player_id ?? null,
    enabled: data?.is_notifications_enabled ?? true,
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    playerId?: string;
    fcmToken?: string;
    enabled?: boolean;
    userIds?: string[];
    notifType?: string;
    title?: string;
    message?: string;
    data?: Record<string, unknown>;
  }>(request);

  if (body.action === 'sync_device') {
    const playerId = body.playerId?.trim();
    if (!playerId || playerId === auth.user.id) {
      return NextResponse.json({ error: 'Invalid playerId' }, { status: 400 });
    }

    const upsertPayload: Record<string, unknown> = {
      user_id: auth.user.id,
      onesignal_player_id: playerId,
      is_notifications_enabled: true,
      updated_at: new Date().toISOString(),
    };
    if (body.fcmToken?.trim()) {
      upsertPayload.fcm_token = body.fcmToken.trim();
    }

    const { error } = await supabaseAdmin
      .from('notifications')
      .upsert(upsertPayload, { onConflict: 'user_id' });

    if (error) {
      return NextResponse.json(
        { error: 'Failed to sync device token', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'set_enabled') {
    const { error } = await supabaseAdmin
      .from('notifications')
      .update({
        is_notifications_enabled: body.enabled === true,
        updated_at: new Date().toISOString(),
      })
      .eq('user_id', auth.user.id);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to update settings', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'create_in_app') {
    const userIds = Array.isArray(body.userIds)
      ? body.userIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    if (userIds.length === 0) {
      return NextResponse.json({ ok: true });
    }

    const now = new Date().toISOString();
    const rows = userIds.map((uid) => ({
      user_id: uid,
      type: body.notifType || 'general',
      title: body.title || '',
      message: body.message || '',
      data: body.data ?? {},
      onclick: body.data ?? {},
      is_read: false,
      created_at: now,
    }));

    const { error } = await supabaseAdmin
      .from('user_notifications')
      .insert(rows);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to insert notifications', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}
