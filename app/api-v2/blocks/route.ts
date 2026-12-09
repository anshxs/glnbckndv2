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
  const targetUserId = searchParams.get('targetUserId')?.trim();
  const mode = searchParams.get('mode')?.trim();

  if (targetUserId && mode === 'status') {
    const [blockedRes, blockedByRes] = await Promise.all([
      supabaseAdmin
        .from('blocked_users')
        .select('id')
        .eq('blocker_id', auth.user.id)
        .eq('blocked_id', targetUserId)
        .limit(1),
      supabaseAdmin
        .from('blocked_users')
        .select('id')
        .eq('blocker_id', targetUserId)
        .eq('blocked_id', auth.user.id)
        .limit(1),
    ]);

    if (blockedRes.error || blockedByRes.error) {
      const err = blockedRes.error ?? blockedByRes.error;
      return NextResponse.json(
        { error: 'Failed to check block status', message: err?.message },
        { status: 500 },
      );
    }

    return NextResponse.json({
      ok: true,
      isBlocked: (blockedRes.data?.length ?? 0) > 0,
      isBlockedBy: (blockedByRes.data?.length ?? 0) > 0,
    });
  }

  const { data, error } = await supabaseAdmin
    .from('blocked_users')
    .select(
      `
      *,
      blocked_user:blocked_id (
        id,
        username,
        name,
        avatarurl
      )
    `,
    )
    .eq('blocker_id', auth.user.id)
    .order('created_at', { ascending: false });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load blocked users', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    data: data ?? [],
    count: data?.length ?? 0,
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    targetUserId?: string;
    ipAddress?: string;
    deviceInfo?: Record<string, unknown>;
  }>(request);
  const targetUserId = body.targetUserId?.trim();

  if (!targetUserId) {
    return NextResponse.json(
      { error: 'targetUserId is required' },
      { status: 400 },
    );
  }
  if (targetUserId === auth.user.id) {
    return NextResponse.json(
      { error: 'Cannot block yourself' },
      { status: 400 },
    );
  }

  const insertPayload: Record<string, unknown> = {
    blocker_id: auth.user.id,
    blocked_id: targetUserId,
  };
  if (body.ipAddress) insertPayload.ip_address = body.ipAddress;
  if (body.deviceInfo) insertPayload.device_info = body.deviceInfo;

  const { error } = await supabaseAdmin
    .from('blocked_users')
    .insert(insertPayload);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to block user', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}

export async function DELETE(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const targetUserId = searchParams.get('targetUserId')?.trim();

  if (!targetUserId) {
    return NextResponse.json(
      { error: 'targetUserId is required' },
      { status: 400 },
    );
  }

  const { error } = await supabaseAdmin
    .from('blocked_users')
    .delete()
    .eq('blocker_id', auth.user.id)
    .eq('blocked_id', targetUserId);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to unblock user', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
