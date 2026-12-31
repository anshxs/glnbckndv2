import { NextRequest, NextResponse } from 'next/server';

import { enrichVideoRecords } from '@/lib/algorithm';
import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';
import { fetchTeamTiersMap } from '@/lib/tier-scrims';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const STORY_COLS =
  'id, user_id, story_type, image_url, text_content, link_url, post_id, spark_id, gradient_colors, media_offset_x, media_offset_y, media_scale, media_rotation, story_overlays, created_at';

/**
 * GET /api-v3/profile/[id]
 *
 * Consolidated single-roundtrip profile endpoint. Replaces 7-9 separate
 * /api-v2 calls on profile open without modifying /api-v2 (old apps stay safe).
 *
 * Returns:
 *   userData, counts, isFollowing, isBlocked, mutualFollowers, mutualTotal,
 *   gameProfiles, posts, sparks, teams, stories, cosmetics
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { id: targetUserId } = await context.params;
  if (!targetUserId) {
    return NextResponse.json({ error: 'User ID required' }, { status: 400 });
  }

  const currentUserId = auth.user.id;
  const isSelf = currentUserId === targetUserId;
  const nowIso = new Date().toISOString();
  const dayAgoIso = new Date(Date.now() - 24 * 3600_000).toISOString();

  try {
    const [
      userRes,
      followersCountRes,
      followingCountRes,
      postsCountRes,
      sparksCountRes,
      postsRes,
      sparksRes,
      gameProfilesRes,
      storiesRes,
      cosmeticsRes,
      myTeamMembershipsRes,
      ledTeamsRes,
      followStatusRes,
      blockStatusRes,
      myFollowingRes,
      targetFollowersRes,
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
        .eq('user_id', targetUserId)
        .is('organization_id', null),
      supabaseAdmin
        .from('sparks_videos')
        .select('id', { count: 'exact', head: true })
        .eq('creator_id', targetUserId)
        .eq('status', 'active'),
      supabaseAdmin
        .from('community_messages')
        .select('id, user_id, text, image_url, image_urls, poll_data, likes, comments, created_at')
        .eq('user_id', targetUserId)
        .is('organization_id', null)
        .order('created_at', { ascending: false })
        .limit(30),
      // Note: sparks_videos has no `tags` column (tags live in sparks_video_tags).
      // We select '*' and enrich via enrichVideoRecords below for tags, org, likes & signed playback URLs.
      supabaseAdmin
        .from('sparks_videos')
        .select('*')
        .eq('creator_id', targetUserId)
        .eq('status', 'active')
        .order('created_at', { ascending: false })
        .limit(30),
      supabaseAdmin
        .from('user_game_profiles')
        .select(
          'game_id, player_uid, player_name, hud_code, hud_layout, game:games(id, name, slug, icon_url)',
        )
        .eq('user_id', targetUserId),
      supabaseAdmin
        .from('user_stories')
        .select(STORY_COLS)
        .eq('user_id', targetUserId)
        .gt('expires_at', nowIso)
        .gte('created_at', dayAgoIso)
        .order('created_at', { ascending: false }),
      supabaseAdmin
        .from('user_cosmetics')
        .select('avatar_frame_id, profile_theme_id')
        .eq('user_id', targetUserId)
        .maybeSingle(),
      supabaseAdmin
        .from('finder_team_members')
        .select('team_id')
        .eq('user_id', targetUserId),
      supabaseAdmin
        .from('finder_teams')
        .select('id')
        .eq('leader_id', targetUserId),
      !isSelf
        ? supabaseAdmin
            .from('followers')
            .select('id')
            .eq('follower_id', currentUserId)
            .eq('following_id', targetUserId)
            .maybeSingle()
        : Promise.resolve({ data: null as { id: string } | null }),
      !isSelf
        ? supabaseAdmin
            .from('blocked_users')
            .select('id')
            .eq('blocker_id', currentUserId)
            .eq('blocked_id', targetUserId)
            .maybeSingle()
        : Promise.resolve({ data: null as { id: string } | null }),
      !isSelf
        ? supabaseAdmin
            .from('followers')
            .select('following_id')
            .eq('follower_id', currentUserId)
        : Promise.resolve({ data: [] as Array<{ following_id: string | null }> }),
      !isSelf
        ? supabaseAdmin
            .from('followers')
            .select('follower_id')
            .eq('following_id', targetUserId)
        : Promise.resolve({ data: [] as Array<{ follower_id: string | null }> }),
    ]);

    if (userRes.error) {
      return NextResponse.json(
        { error: 'Failed to load profile', message: userRes.error.message },
        { status: 500 },
      );
    }

    if (!userRes.data) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // 1. Hydrate mutual followers preview (max 3)
    let mutualFollowers: Record<string, unknown>[] = [];
    let mutualTotal = 0;
    if (!isSelf) {
      const myFollowing = new Set(
        (myFollowingRes.data ?? [])
          .map((r) => (r.following_id ? String(r.following_id) : null))
          .filter((v): v is string => Boolean(v)),
      );
      const mutualIds = (targetFollowersRes.data ?? [])
        .map((r) => (r.follower_id ? String(r.follower_id) : null))
        .filter((v): v is string => typeof v === 'string' && v.length > 0)
        .filter((v) => myFollowing.has(v));
      mutualTotal = mutualIds.length;
      const previewIds = mutualIds.slice(0, 3);
      if (previewIds.length > 0) {
        const { data: mutualUsers } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('id, username, name, avatarurl')
          .in('id', previewIds);
        const byId = new Map<string, Record<string, unknown>>();
        for (const u of mutualUsers ?? []) {
          if (u.id) byId.set(String(u.id), u as Record<string, unknown>);
        }
        mutualFollowers = previewIds
          .map((id) => byId.get(id))
          .filter((u): u is Record<string, unknown> => Boolean(u));
      }
    }

    // 2. Hydrate user's teams (member or leader)
    const teamIdSet = new Set<string>();
    if (!myTeamMembershipsRes.error) {
      for (const m of myTeamMembershipsRes.data ?? []) {
        if (m.team_id) teamIdSet.add(String(m.team_id));
      }
    }
    if (!ledTeamsRes.error) {
      for (const t of ledTeamsRes.data ?? []) {
        if (t.id) teamIdSet.add(String(t.id));
      }
    }

    let teams: Record<string, unknown>[] = [];
    if (teamIdSet.size > 0) {
      const teamIds = Array.from(teamIdSet);
      const [teamRowsRes, teamMemberRowsRes, tiersMap] = await Promise.all([
        supabaseAdmin
          .from('finder_teams')
          .select('*')
          .in('id', teamIds)
          .order('created_at', { ascending: false }),
        supabaseAdmin
          .from('finder_team_members')
          .select('*')
          .in('team_id', teamIds)
          .order('joined_at', { ascending: true }),
        fetchTeamTiersMap(teamIds),
      ]);

      const teamRows = (teamRowsRes.data ?? []) as Record<string, unknown>[];
      const teamMemberRows = (teamMemberRowsRes.data ?? []) as Record<
        string,
        unknown
      >[];

      const memberUserIds = new Set<string>();
      for (const t of teamRows) {
        if (t.leader_id) memberUserIds.add(String(t.leader_id));
      }
      for (const m of teamMemberRows) {
        if (m.user_id) memberUserIds.add(String(m.user_id));
      }

      const memberProfiles: Record<string, Record<string, unknown>> = {};
      if (memberUserIds.size > 0) {
        const { data: profiles } = await supabaseAdmin
          .from('sensitive_userdata')
          .select('id, name, username, avatarurl, ffuid, ffname')
          .in('id', Array.from(memberUserIds));
        for (const p of profiles ?? []) {
          memberProfiles[String(p.id)] = {
            id: String(p.id),
            name: p.name ?? p.username ?? 'Player',
            username: p.username ?? '',
            avatarurl: p.avatarurl ?? null,
            ffuid: p.ffuid ?? null,
            ffname: p.ffname ?? null,
          };
        }
      }

      const membersByTeam: Record<string, Record<string, unknown>[]> = {};
      for (const m of teamMemberRows) {
        const tid = String(m.team_id);
        const uid = String(m.user_id);
        (membersByTeam[tid] ??= []).push({
          id: String(m.id),
          team_id: tid,
          user_id: uid,
          role: m.role,
          joined_at: m.joined_at,
          user: memberProfiles[uid] ?? { id: uid, name: 'Player', username: '' },
        });
      }

      teams = teamRows.map((t) => {
        const tid = String(t.id);
        const leaderId = String(t.leader_id ?? '');
        const tMembers = membersByTeam[tid] ?? [];
        const maxPlayers = Math.min(6, Math.max(2, Number(t.max_players ?? 6)));
        return {
          ...t,
          max_players: maxPlayers,
          member_count: tMembers.length,
          is_full: tMembers.length >= 4,
          is_leader: leaderId === currentUserId,
          is_member:
            leaderId === currentUserId ||
            tMembers.some((m) => m.user_id === currentUserId),
          leader: memberProfiles[leaderId] ?? null,
          members: tMembers,
          tiers: tiersMap.get(tid) ?? [],
        };
      });
    }

    const userData: Record<string, unknown> = {
      ...(userRes.data as Record<string, unknown>),
    };
    const totalPostsAndSparks =
      (postsCountRes.count ?? 0) + (sparksCountRes.count ?? 0);
    userData.posts_count = totalPostsAndSparks;
    const rawSparks = !sparksRes.error ? (sparksRes.data ?? []) : [];
    let sparks: unknown[] = [];
    if (rawSparks.length > 0) {
      try {
        sparks = await enrichVideoRecords(rawSparks, currentUserId);
      } catch (enrichErr) {
        console.warn('[api-v3/profile/[id]] enrichVideoRecords fallback:', enrichErr);
        const creatorMeta = {
          id: targetUserId,
          username: userData.username ?? null,
          name: userData.name ?? null,
          avatarurl: userData.avatarurl ?? null,
          is_bluetick: userData.is_bluetick === true,
          is_redtick: userData.is_redtick === true,
        };
        sparks = rawSparks.map((s) => ({
          ...(s as Record<string, unknown>),
          creator: creatorMeta,
          tags: [],
        }));
      }
    }

    const rawPosts = (postsRes.error ? [] : (postsRes.data ?? [])) as Array<
      Record<string, unknown>
    >;
    const pollIds = rawPosts
      .filter((p) => p.poll_data && typeof p.poll_data === 'object')
      .map((p) => String(p.id ?? ''))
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
    const posts = rawPosts.map((p) => {
      if (!p.poll_data || typeof p.poll_data !== 'object') return p;
      const poll = p.poll_data as {
        options?: Array<{ id?: unknown }>;
        results_public?: boolean;
      };
      const mid = String(p.id ?? '');
      const canSeeResults =
        poll.results_public !== false ||
        String(p.user_id ?? '') === currentUserId;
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

    return NextResponse.json(
      {
        ok: true,
        apiVersion: 'v3',
        data: {
          userData,
          counts: {
            followers: followersCountRes.count ?? 0,
            following: followingCountRes.count ?? 0,
            posts: totalPostsAndSparks,
            sparks: sparksCountRes.count ?? 0,
          },
          isFollowing: Boolean(followStatusRes.data),
          isBlocked: Boolean(blockStatusRes.data),
          mutualFollowers,
          mutualTotal,
          gameProfiles: gameProfilesRes.error ? [] : (gameProfilesRes.data ?? []),
          posts,
          sparks,
          teams,
          stories: storiesRes.error ? [] : (storiesRes.data ?? []),
          cosmetics: {
            avatarFrameId: cosmeticsRes.error
              ? null
              : (cosmeticsRes.data?.avatar_frame_id ?? null),
            profileThemeId: cosmeticsRes.error
              ? null
              : (cosmeticsRes.data?.profile_theme_id ?? null),
          },
        },
      },
      {
        headers: {
          'Cache-Control': 'private, max-age=15, stale-while-revalidate=30',
        },
      },
    );
  } catch (err) {
    console.error('[api-v3/profile/[id]] GET error:', err);
    return NextResponse.json(
      {
        error: 'Failed to load profile bundle',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
