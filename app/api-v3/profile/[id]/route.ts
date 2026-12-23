import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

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
        .select('id, text, image_url, image_urls, likes, comments, created_at')
        .eq('user_id', targetUserId)
        .is('organization_id', null)
        .order('created_at', { ascending: false })
        .limit(30),
      supabaseAdmin
        .from('sparks_videos')
        .select(
          'id, creator_id, video_url, thumbnail_url, caption, duration_ms, category, view_count, like_count, comment_count, share_count, save_count, created_at, tags, game_ids, status, visibility',
        )
        .eq('creator_id', targetUserId)
        .eq('status', 'active')
        .order('created_at', { ascending: false })
        .limit(30),
      supabaseAdmin
        .from('user_game_profiles')
        .select(
          'game_id, player_uid, player_name, game:games(id, name, slug, icon_url)',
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
        : Promise.resolve({ data: null }),
      !isSelf
        ? supabaseAdmin
            .from('blocked_users')
            .select('id')
            .eq('blocker_id', currentUserId)
            .eq('blocked_id', targetUserId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      !isSelf
        ? supabaseAdmin
            .from('followers')
            .select('following_id')
            .eq('follower_id', currentUserId)
        : Promise.resolve({ data: [] }),
      !isSelf
        ? supabaseAdmin
            .from('followers')
            .select('follower_id')
            .eq('following_id', targetUserId)
        : Promise.resolve({ data: [] }),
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
          .map((r) => (r as { following_id?: unknown }).following_id?.toString())
          .filter((v): v is string => Boolean(v)),
      );
      const mutualIds = (targetFollowersRes.data ?? [])
        .map((r) => (r as { follower_id?: unknown }).follower_id?.toString())
        .filter((v): v is string => Boolean(v) && myFollowing.has(v));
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
    for (const m of myTeamMembershipsRes.data ?? []) {
      if (m.team_id) teamIdSet.add(String(m.team_id));
    }
    for (const t of ledTeamsRes.data ?? []) {
      if (t.id) teamIdSet.add(String(t.id));
    }

    let teams: Record<string, unknown>[] = [];
    if (teamIdSet.size > 0) {
      const teamIds = Array.from(teamIdSet);
      const [{ data: teamRows }, { data: teamMemberRows }] = await Promise.all([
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
      ]);

      const memberUserIds = new Set<string>();
      for (const t of teamRows ?? []) {
        if (t.leader_id) memberUserIds.add(String(t.leader_id));
      }
      for (const m of teamMemberRows ?? []) {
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
      for (const m of teamMemberRows ?? []) {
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

      teams = (teamRows ?? []).map((t) => {
        const tid = String(t.id);
        const tMembers = membersByTeam[tid] ?? [];
        const maxPlayers = Math.min(6, Math.max(2, Number(t.max_players ?? 6)));
        return {
          ...t,
          max_players: maxPlayers,
          member_count: tMembers.length,
          is_full: tMembers.length >= 4,
          is_leader: String(t.leader_id) === currentUserId,
          is_member:
            String(t.leader_id) === currentUserId ||
            tMembers.some((m) => m.user_id === currentUserId),
          leader: memberProfiles[String(t.leader_id)] ?? null,
          members: tMembers,
        };
      });
    }

    const userData = userRes.data as Record<string, unknown>;
    const creatorMeta = {
      id: targetUserId,
      username: userData.username ?? null,
      name: userData.name ?? null,
      avatar_url: userData.avatarurl ?? null,
      is_bluetick: userData.is_bluetick === true,
      is_redtick: userData.is_redtick === true,
    };

    const sparks = (sparksRes.data ?? []).map((s) => ({
      ...s,
      creator: creatorMeta,
    }));

    return NextResponse.json(
      {
        ok: true,
        apiVersion: 'v3',
        data: {
          userData,
          counts: {
            followers: followersCountRes.count ?? 0,
            following: followingCountRes.count ?? 0,
            posts: postsCountRes.count ?? 0,
            sparks: sparksCountRes.count ?? 0,
          },
          isFollowing: Boolean(followStatusRes.data),
          isBlocked: Boolean(blockStatusRes.data),
          mutualFollowers,
          mutualTotal,
          gameProfiles: gameProfilesRes.data ?? [],
          posts: postsRes.data ?? [],
          sparks,
          teams,
          stories: storiesRes.data ?? [],
          cosmetics: {
            avatarFrameId: cosmeticsRes.data?.avatar_frame_id ?? null,
            profileThemeId: cosmeticsRes.data?.profile_theme_id ?? null,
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
