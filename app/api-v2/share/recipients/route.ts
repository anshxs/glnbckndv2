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

  const userId = auth.user.id;
  const [followingRes, followersRes] = await Promise.all([
    supabaseAdmin
      .from('followers')
      .select('following_id')
      .eq('follower_id', userId)
      .limit(100),
    supabaseAdmin
      .from('followers')
      .select('follower_id')
      .eq('following_id', userId)
      .limit(100),
  ]);

  const followingIds = (followingRes.data ?? [])
    .map((r) => r.following_id?.toString())
    .filter((id): id is string => Boolean(id));
  const followerIds = (followersRes.data ?? [])
    .map((r) => r.follower_id?.toString())
    .filter((id): id is string => Boolean(id));

  const socialIds = Array.from(new Set([...followingIds, ...followerIds]));
  const socialUsers: Record<string, unknown> = {};

  if (socialIds.length > 0) {
    const { data: users } = await supabaseAdmin
      .from('sensitive_userdata')
      .select(
        'id, username, name, avatarurl, isonline, rank, is_bluetick, is_redtick',
      )
      .in('id', socialIds);

    for (const u of users ?? []) {
      if (u.id) socialUsers[String(u.id)] = u;
    }
  }

  return NextResponse.json({
    ok: true,
    data: {
      followingIds,
      followerIds,
      socialUsers,
    },
  });
}
