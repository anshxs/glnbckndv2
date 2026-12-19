import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { sendFcmToUsers } from '@/lib/fcm';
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

  if (type === 'player_id' || type === 'fcm_token') {
    const { data, error } = await supabaseAdmin
      .from('notifications')
      .select('fcm_token')
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load notification token', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({
      ok: true,
      fcmToken: data?.fcm_token ?? null,
      playerId: data?.fcm_token ?? null,
    });
  }

  const { data, error } = await supabaseAdmin
    .from('notifications')
    .select('fcm_token, is_notifications_enabled')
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
    fcmToken: data?.fcm_token ?? null,
    playerId: data?.fcm_token ?? null,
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
    imageUrl?: string;
    androidChannelId?: string;
    sendPush?: boolean;
    data?: Record<string, unknown>;
  }>(request);

  if (body.action === 'sync_fcm' || body.action === 'sync_device') {
    const token = (body.fcmToken ?? body.playerId)?.trim();

    if (!token || token === auth.user.id) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
    }

    const upsertPayload: Record<string, unknown> = {
      user_id: auth.user.id,
      fcm_token: token,
      is_notifications_enabled: true,
      updated_at: new Date().toISOString(),
    };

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
      .upsert(
        {
          user_id: auth.user.id,
          is_notifications_enabled: body.enabled === true,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' },
      );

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

    if (body.sendPush && body.title && body.message) {
      await sendFcmToUsers(supabaseAdmin, userIds, {
        title: body.title,
        body: body.message,
        data: body.data,
        imageUrl: body.imageUrl,
        androidChannelId: body.androidChannelId,
      });
    }

    return NextResponse.json({ ok: true });
  }

  if (body.action === 'send_push') {
    const userIds = Array.isArray(body.userIds)
      ? body.userIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    if (userIds.length === 0 || !body.title || !body.message) {
      return NextResponse.json(
        { error: 'userIds, title, and message are required' },
        { status: 400 },
      );
    }

    const result = await sendFcmToUsers(supabaseAdmin, userIds, {
      title: body.title,
      body: body.message,
      data: body.data,
      imageUrl: body.imageUrl,
      androidChannelId: body.androidChannelId,
    });

    return NextResponse.json({ ok: true, ...result });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}
