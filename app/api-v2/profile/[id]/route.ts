import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const STORY_COLS =
  'id, user_id, story_type, image_url, text_content, link_url, post_id, spark_id, gradient_colors, media_offset_x, media_offset_y, media_scale, media_rotation, story_overlays, created_at';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { id: targetUserId } = await context.params;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      targetUserId,
    )
  ) {
    return NextResponse.json(
      { error: 'Invalid profile ID', message: 'Expected a valid user UUID.' },
      { status: 400 },
    );
  }
  const currentUserId = auth.user.id;
  const { searchParams } = new URL(request.url);
  const type = searchParams.get('type')?.trim() || 'summary';

  if (type === 'game_profiles') {
    const { data, error } = await supabaseAdmin
      .from('user_game_profiles')
      .select(
        'game_id, player_uid, player_name, hud_code, hud_layout, game:games(id, name, slug, icon_url)',
      )
      .eq('user_id', targetUserId);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load game profiles', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  if (type === 'stories') {
    const nowIso = new Date().toISOString();
    const dayAgoIso = new Date(Date.now() - 24 * 3600_000).toISOString();
    const { data, error } = await supabaseAdmin
      .from('user_stories')
      .select(STORY_COLS)
      .eq('user_id', targetUserId)
      .gt('expires_at', nowIso)
      .gte('created_at', dayAgoIso)
      .order('created_at', { ascending: false });

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load stories', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  if (type === 'posts') {
    const rawLimit = Number(searchParams.get('limit') ?? '18');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 60)
      : 18;
    const before = searchParams.get('before')?.trim();

    let query = supabaseAdmin
      .from('community_messages')
      .select('id, user_id, text, image_url, image_urls, poll_data, likes, comments, created_at')
      .eq('user_id', targetUserId)
      .is('organization_id', null);

    if (before) {
      query = query.lt('created_at', before);
    }

    const { data, error } = await query
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load profile posts', message: error.message },
        { status: 500 },
      );
    }
    const postRows = (data ?? []) as Array<Record<string, unknown>>;
    const pollIds = postRows
      .filter((r) => r.poll_data && typeof r.poll_data === 'object')
      .map((r) => String(r.id ?? ''))
      .filter(Boolean);
    const votesByMsg = new Map<
      string,
      Array<{ user_id: string; option_ids: string[] }>
    >();
    if (pollIds.length > 0) {
      const { data: voteRows, error: voteErr } = await supabaseAdmin
        .from('community_poll_votes')
        .select('message_id, user_id, option_ids')
        .in('message_id', pollIds);
      if (!voteErr) {
        for (const v of voteRows ?? []) {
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
    }
    const hydratedPosts = postRows.map((p) => {
      if (!p.poll_data || typeof p.poll_data !== 'object') return p;
      const poll = p.poll_data as {
        options?: Array<{ id?: unknown }>;
        results_public?: boolean;
      };
      const mid = String(p.id ?? '');
      const canSeeResults =
        poll.results_public !== false || String(p.user_id ?? '') === currentUserId;
      const list = votesByMsg.get(mid) ?? [];
      const myVote = list.find((v) => v.user_id === currentUserId);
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
        ...p,
        poll_summary: {
          myVoteOptionIds: myVote?.option_ids ?? [],
          totalVotes: list.length,
          countsByOption: canSeeResults ? countsByOption : {},
          canSeeResults,
        },
      };
    });
    return NextResponse.json({ ok: true, data: hydratedPosts });
  }

  if (type === 'mutual') {
    if (currentUserId === targetUserId) {
      return NextResponse.json({
        ok: true,
        data: { mutualFollowers: [], total: 0 },
      });
    }

    const [myFollowingRes, targetFollowersRes] = await Promise.all([
      supabaseAdmin
        .from('followers')
        .select('following_id')
        .eq('follower_id', currentUserId),
      supabaseAdmin
        .from('followers')
        .select('follower_id')
        .eq('following_id', targetUserId),
    ]);

    const myFollowing = new Set(
      (myFollowingRes.data ?? [])
        .map((r) => r.following_id?.toString())
        .filter((v): v is string => Boolean(v)),
    );
    const mutualIds = (targetFollowersRes.data ?? [])
      .map((r) => r.follower_id?.toString())
      .filter((v): v is string => Boolean(v) && myFollowing.has(v));

    if (mutualIds.length === 0) {
      return NextResponse.json({
        ok: true,
        data: { mutualFollowers: [], total: 0 },
      });
    }

    const previewIds = mutualIds.slice(0, 3);
    const { data: users } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id, username, name, avatarurl')
      .in('id', previewIds);

    const userMap = new Map<string, unknown>();
    for (const u of users ?? []) {
      if (u.id) userMap.set(String(u.id), u);
    }
    const orderedPreview = previewIds
      .map((id) => userMap.get(id))
      .filter(Boolean);

    return NextResponse.json({
      ok: true,
      data: { mutualFollowers: orderedPreview, total: mutualIds.length },
    });
  }

  if (type === 'followers_screen') {
    const tab = (searchParams.get('tab')?.trim().toLowerCase() || 'both') as
      | 'followers'
      | 'following'
      | 'both';
    const rawLimit = Number(searchParams.get('limit') ?? '20');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50)
      : 20;
    const rawOffset = Number(searchParams.get('offset') ?? '0');
    const offset = Number.isFinite(rawOffset)
      ? Math.max(Math.trunc(rawOffset), 0)
      : 0;
    const rangeEnd = offset + limit - 1;

    const loadFollowersPage = tab === 'followers' || tab === 'both';
    const loadFollowingPage = tab === 'following' || tab === 'both';

    const [
      userRes,
      followersCountRes,
      followingCountRes,
      followersRowsRes,
      followingRowsRes,
    ] = await Promise.all([
      supabaseAdmin
        .from('sensitive_userdata')
        .select('id, username, name, avatarurl, followercount, followingcount')
        .eq('id', targetUserId)
        .maybeSingle(),
      supabaseAdmin
        .from('followers')
        .select('id', { count: 'exact', head: true })
        .eq('following_id', targetUserId),
      supabaseAdmin
        .from('followers')
        .select('id', { count: 'exact', head: true })
        .eq('follower_id', targetUserId),
      loadFollowersPage
        ? supabaseAdmin
            .from('followers')
            .select('follower_id, created_at')
            .eq('following_id', targetUserId)
            .order('created_at', { ascending: false })
            .range(offset, rangeEnd)
        : Promise.resolve({ data: [] as { follower_id?: unknown; created_at?: unknown }[] }),
      loadFollowingPage
        ? supabaseAdmin
            .from('followers')
            .select('following_id, created_at')
            .eq('follower_id', targetUserId)
            .order('created_at', { ascending: false })
            .range(offset, rangeEnd)
        : Promise.resolve({ data: [] as { following_id?: unknown; created_at?: unknown }[] }),
    ]);

    const followerIds = (followersRowsRes.data ?? [])
      .map((r) => r.follower_id?.toString())
      .filter((v): v is string => Boolean(v));
    const followingIds = (followingRowsRes.data ?? [])
      .map((r) => r.following_id?.toString())
      .filter((v): v is string => Boolean(v));
    const allIds = Array.from(new Set([...followerIds, ...followingIds]));

    const usersById: Record<string, Record<string, unknown>> = {};
    const myFollowedIds = new Set<string>();
    if (allIds.length > 0) {
      const [usersRes, myFollowRes] = await Promise.all([
        supabaseAdmin
          .from('sensitive_userdata')
          .select(
            'id, username, name, ffname, avatarurl, isonline, rank, is_bluetick, is_redtick',
          )
          .in('id', allIds),
        supabaseAdmin
          .from('followers')
          .select('following_id')
          .eq('follower_id', currentUserId)
          .in('following_id', allIds),
      ]);
      for (const u of usersRes.data ?? []) {
        if (u.id) usersById[String(u.id)] = u as Record<string, unknown>;
      }
      for (const row of myFollowRes.data ?? []) {
        if (row.following_id) myFollowedIds.add(String(row.following_id));
      }
    }

    const hydrateList = (
      rows: { follower_id?: unknown; following_id?: unknown; created_at?: unknown }[],
      key: 'follower_id' | 'following_id',
    ) =>
      rows
        .map((rel) => {
          const uid = rel[key]?.toString();
          if (!uid) return null;
          const user = usersById[uid];
          if (!user) return null;
          return {
            id: user.id,
            username: user.username,
            name: user.name,
            ffname: user.ffname,
            avatarurl: user.avatarurl,
            isonline: user.isonline,
            rank: user.rank != null ? String(user.rank) : null,
            is_bluetick: user.is_bluetick === true,
            is_redtick: user.is_redtick === true,
            is_following: myFollowedIds.has(uid),
            followed_at: rel.created_at,
          };
        })
        .filter(Boolean);

    const followersRawCount = (followersRowsRes.data ?? []).length;
    const followingRawCount = (followingRowsRes.data ?? []).length;
    const totalFollowers = followersCountRes.count ?? followersRawCount;
    const totalFollowing = followingCountRes.count ?? followingRawCount;
    const followers = hydrateList(followersRowsRes.data ?? [], 'follower_id');
    const following = hydrateList(followingRowsRes.data ?? [], 'following_id');
    const headerUserData = userRes.data
      ? {
          ...(userRes.data as Record<string, unknown>),
          followercount: totalFollowers,
          followingcount: totalFollowing,
        }
      : null;

    return NextResponse.json({
      ok: true,
      data: {
        userData: headerUserData,
        followers,
        following,
        hasMoreFollowers:
          loadFollowersPage &&
          followersRawCount >= limit &&
          offset + followersRawCount < totalFollowers,
        hasMoreFollowing:
          loadFollowingPage &&
          followingRawCount >= limit &&
          offset + followingRawCount < totalFollowing,
      },
    });
  }

  // Default: profile summary
  const isSelf = currentUserId === targetUserId;
  const [
    userRes,
    followersCountRes,
    followingCountRes,
    postsCountRes,
    sparksCountRes,
    isFollowingRes,
    isBlockedRes,
  ] = await Promise.all([
    supabaseAdmin
      .from('sensitive_userdata')
      .select(
        '*, primary_game:games!sensitive_userdata_primary_game_id_fkey(id, name, slug, icon_url)',
      )
      .eq('id', targetUserId)
      .maybeSingle(),
    supabaseAdmin
      .from('followers')
      .select('id', { count: 'exact', head: true })
      .eq('following_id', targetUserId),
    supabaseAdmin
      .from('followers')
      .select('id', { count: 'exact', head: true })
      .eq('follower_id', targetUserId),
    supabaseAdmin
      .from('community_messages')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', targetUserId),
    supabaseAdmin
      .from('sparks_videos')
      .select('id', { count: 'exact', head: true })
      .eq('creator_id', targetUserId),
    isSelf
      ? Promise.resolve({ data: null })
      : supabaseAdmin
          .from('followers')
          .select('id')
          .eq('follower_id', currentUserId)
          .eq('following_id', targetUserId)
          .maybeSingle(),
    isSelf
      ? Promise.resolve({ data: null })
      : supabaseAdmin
          .from('blocked_users')
          .select('id')
          .eq('blocker_id', currentUserId)
          .eq('blocked_id', targetUserId)
          .maybeSingle(),
  ]);

  if (userRes.error) {
    return NextResponse.json(
      { error: 'Failed to load profile', message: userRes.error.message },
      { status: 500 },
    );
  }

  const userData = userRes.data
    ? { ...(userRes.data as Record<string, unknown>) }
    : null;
  if (userData) {
    userData.followercount = followersCountRes.count ?? 0;
    userData.followingcount = followingCountRes.count ?? 0;
    const existingPostsCount = Number(userData.posts_count ?? 0);
    if (existingPostsCount === 0) {
      userData.posts_count =
        (postsCountRes.count ?? 0) + (sparksCountRes.count ?? 0);
    }
  }

  return NextResponse.json({
    ok: true,
    data: {
      userData,
      isFollowing: isFollowingRes.data != null,
      isBlocked: isBlockedRes.data != null,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    postIds?: string[];
  }>(request);

  if (body.action === 'liked_posts') {
    const postIds = Array.isArray(body.postIds)
      ? body.postIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    if (postIds.length === 0) {
      return NextResponse.json({ ok: true, likedIds: [] });
    }

    const { data, error } = await supabaseAdmin
      .from('community_likes')
      .select('message_id')
      .eq('user_id', auth.user.id)
      .in('message_id', postIds);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load liked posts', message: error.message },
        { status: 500 },
      );
    }

    const likedIds = (data ?? [])
      .map((r) => r.message_id?.toString())
      .filter((id): id is string => Boolean(id));

    return NextResponse.json({ ok: true, likedIds });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}
