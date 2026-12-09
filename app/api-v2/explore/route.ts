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
  const { searchParams } = new URL(request.url);
  const type = searchParams.get('type')?.trim() || 'posts';

  if (type === 'bootstrap') {
    const [userRes, gameRes] = await Promise.all([
      supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'avatarurl, location_lat, location_lng, selected_game_ids, location_sharing_enabled',
        )
        .eq('id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('games')
        .select('id')
        .eq('slug', 'free-fire')
        .maybeSingle(),
    ]);

    if (userRes.error || gameRes.error) {
      const err = userRes.error ?? gameRes.error;
      return NextResponse.json(
        { error: 'Failed to load explore bootstrap', message: err?.message },
        { status: 500 },
      );
    }

    return NextResponse.json({
      ok: true,
      data: {
        user: userRes.data ?? null,
        freeFireGameId: gameRes.data?.id ?? null,
      },
    });
  }

  const rawOffset = Number(searchParams.get('offset') ?? '0');
  const rawLimit = Number(searchParams.get('limit') ?? '12');
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50)
    : 12;

  const { data: rowsRaw, error } = await supabaseAdmin
    .from('community_messages')
    .select('*')
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load explore posts', message: error.message },
      { status: 500 },
    );
  }

  const rows = (rowsRaw ?? []) as Record<string, unknown>[];
  const userIds = Array.from(
    new Set(
      rows
        .map((post) => post.user_id?.toString())
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const postIds = rows
    .map((post) => post.id?.toString())
    .filter((id): id is string => Boolean(id));

  const [usersRes, likesRes] = await Promise.all([
    userIds.length > 0
      ? supabaseAdmin
          .from('sensitive_userdata')
          .select(
            'id, name, username, avatarurl, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
          )
          .in('id', userIds)
      : Promise.resolve({ data: [] }),
    postIds.length > 0
      ? supabaseAdmin
          .from('community_likes')
          .select('message_id')
          .eq('user_id', userId)
          .in('message_id', postIds)
      : Promise.resolve({ data: [] }),
  ]);

  const users: Record<string, unknown> = {};
  for (const u of usersRes.data ?? []) {
    if (u.id) users[String(u.id)] = u;
  }

  const posts = rows.map((post) => ({
    ...post,
    author: post.user_id ? users[String(post.user_id)] ?? null : null,
  }));

  const likedPostIds = (likesRes.data ?? [])
    .map((l) => l.message_id?.toString())
    .filter((id): id is string => Boolean(id));

  return NextResponse.json({
    ok: true,
    data: { posts, likedPostIds },
  });
}
