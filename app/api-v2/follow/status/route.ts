import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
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
  const type = searchParams.get('type')?.trim() || 'summary';

  if (type === 'is_following') {
    const { data, error } = await supabaseAdmin
      .from('followers')
      .select('id')
      .eq('follower_id', auth.user.id)
      .eq('following_id', targetUserId)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to check follow status', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, isFollowing: data != null });
  }

  if (type === 'followers') {
    const rawLimit = Number(searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200)
      : 100;
    const rawOffset = Number(searchParams.get('offset') ?? '0');
    const offset = Number.isFinite(rawOffset)
      ? Math.max(Math.trunc(rawOffset), 0)
      : 0;

    const { data, error } = await supabaseAdmin
      .from('followers')
      .select('id, follower_id, created_at')
      .eq('following_id', targetUserId)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load followers', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({
      ok: true,
      data: data ?? [],
      hasMore: (data?.length ?? 0) >= limit,
    });
  }

  if (type === 'following') {
    const rawLimit = Number(searchParams.get('limit') ?? '100');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200)
      : 100;
    const rawOffset = Number(searchParams.get('offset') ?? '0');
    const offset = Number.isFinite(rawOffset)
      ? Math.max(Math.trunc(rawOffset), 0)
      : 0;

    const { data, error } = await supabaseAdmin
      .from('followers')
      .select('id, following_id, created_at')
      .eq('follower_id', targetUserId)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load following', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({
      ok: true,
      data: data ?? [],
      hasMore: (data?.length ?? 0) >= limit,
    });
  }

  const [followersRes, followingRes] = await Promise.all([
    supabaseAdmin
      .from('followers')
      .select('id', { count: 'exact', head: true })
      .eq('following_id', targetUserId),
    supabaseAdmin
      .from('followers')
      .select('id', { count: 'exact', head: true })
      .eq('follower_id', targetUserId),
  ]);

  if (followersRes.error || followingRes.error) {
    const err = followersRes.error ?? followingRes.error;
    return NextResponse.json(
      { error: 'Failed to load follow counts', message: err?.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    followers: followersRes.count ?? 0,
    following: followingRes.count ?? 0,
  });
}
