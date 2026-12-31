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

  const pollIds = rows
    .filter((post) => post.poll_data && typeof post.poll_data === 'object')
    .map((post) => String(post.id ?? ''))
    .filter(Boolean);

  const [usersRes, likesRes, pollVotesRes] = await Promise.all([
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
    pollIds.length > 0
      ? supabaseAdmin
          .from('community_poll_votes')
          .select('message_id, user_id, option_ids')
          .in('message_id', pollIds)
      : Promise.resolve({
          data: [] as Array<{
            message_id: string | null;
            user_id: string | null;
            option_ids: unknown;
          }>,
          error: null,
        }),
  ]);

  const users: Record<string, unknown> = {};
  for (const u of usersRes.data ?? []) {
    if (u.id) users[String(u.id)] = u;
  }

  const votesByMsg = new Map<
    string,
    Array<{ user_id: string; option_ids: string[] }>
  >();
  if (!pollVotesRes.error) {
    for (const v of pollVotesRes.data ?? []) {
      const mid = v.message_id ? String(v.message_id) : '';
      if (!mid) continue;
      const list = votesByMsg.get(mid) ?? [];
      list.push({
        user_id: String(v.user_id ?? ''),
        option_ids: Array.isArray(v.option_ids)
          ? v.option_ids.map((x) => String(x))
          : [],
      });
      votesByMsg.set(mid, list);
    }
  }

  const posts = rows.map((post) => {
    const base: Record<string, unknown> = {
      ...post,
      author: post.user_id ? users[String(post.user_id)] ?? null : null,
    };
    if (!post.poll_data || typeof post.poll_data !== 'object') {
      return base;
    }
    const poll = post.poll_data as {
      options?: Array<{ id?: unknown }>;
      results_public?: boolean;
    };
    const mid = String(post.id ?? '');
    const canSeeResults =
      poll.results_public !== false || String(post.user_id ?? '') === userId;
    const list = votesByMsg.get(mid) ?? [];
    const myVote = list.find((v) => v.user_id === userId);
    const countsByOption: Record<string, number> = {};
    if (canSeeResults && Array.isArray(poll.options)) {
      for (const opt of poll.options) {
        if (opt.id != null) countsByOption[String(opt.id)] = 0;
      }
      for (const v of list) {
        for (const oid of v.option_ids) {
          if (oid in countsByOption) countsByOption[oid] += 1;
        }
      }
    }
    return {
      ...base,
      poll_summary: {
        myVoteOptionIds: myVote?.option_ids ?? [],
        totalVotes: list.length,
        countsByOption: canSeeResults ? countsByOption : {},
        canSeeResults,
      },
    };
  });

  const likedPostIds = (likesRes.data ?? [])
    .map((l) => l.message_id?.toString())
    .filter((id): id is string => Boolean(id));

  return NextResponse.json({
    ok: true,
    data: { posts, likedPostIds },
  });
}
