import { NextRequest, NextResponse } from 'next/server';

import { guardApiV2Request } from '@/lib/api-v2-guards';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ORG_COLUMNS =
  'id, name, slug, description, logo_url, banner_url, contact, support_contact, discord_url, instagram_url, youtube_url, website_url, is_verified, owner_id, created_at';

const LEADERBOARD_COLS =
  'id, username, name, avatarurl, rank, is_bluetick, is_redtick, isonline, lastseen, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)';

function extractYouTubeVideoId(url: string): string | null {
  if (!url) return null;
  const regExp =
    /^.*(?:(?:youtu\.be\/|v\/|vi\/|u\/\w\/|embed\/|shorts\/|live\/)|(?:(?:watch)?\?v(?:i)?=|\&v(?:i)?=))([^#&?]*).*/;
  const match = url.match(regExp);
  return match && match[1]?.length === 11 ? match[1] : null;
}

/**
 * GET /api-v3/explore
 *
 * Consolidated single-roundtrip endpoint for Explore screen.
 * Replaces 7 separate /api-v2 calls:
 *   explore?type=bootstrap, explore?type=posts, explore/streams,
 *   marketplace/editors, marketplace/designers, organizations?limit=5, leaderboard.
 * /api-v2 stays completely untouched so old apps never break.
 */
export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;

  const userId = guard.user.id;
  const { searchParams } = new URL(request.url);
  const rawOffset = Number(searchParams.get('offset') ?? '0');
  const rawLimit = Number(searchParams.get('limit') ?? '18');
  const offset = Number.isFinite(rawOffset)
    ? Math.max(Math.trunc(rawOffset), 0)
    : 0;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50)
    : 18;

  try {
    const nowMs = Date.now();
    const [userRes, postsRes, sharedExplore] = await Promise.all([
      supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'avatarurl, location_lat, location_lng, selected_game_ids, location_sharing_enabled',
        )
        .eq('id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('community_messages')
        .select('*')
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1),
      serverCache.getOrSetStale('explore:shared_v1', 60_000, 10 * 60_000, async () => {
        const [
          freeFireGameRes,
          streamsRes,
          editorsRes,
          designersRes,
          orgsRes,
          leaderboardRes,
        ] = await Promise.all([
          supabaseAdmin
            .from('games')
            .select('id')
            .eq('slug', 'free-fire')
            .maybeSingle(),
          supabaseAdmin
            .from('live_streams')
            .select('id, stream_url, display, display_order, created_at')
            .eq('display', true)
            .order('display_order', { ascending: true })
            .order('created_at', { ascending: false }),
          supabaseAdmin
            .from('editors')
            .select('*')
            .eq('is_active', true)
            .order('is_verified', { ascending: false })
            .order('created_at', { ascending: false }),
          supabaseAdmin
            .from('designers')
            .select('*')
            .eq('is_active', true)
            .order('is_verified', { ascending: false })
            .order('created_at', { ascending: false }),
          supabaseAdmin
            .from('organizations')
            .select(ORG_COLUMNS)
            .order('is_verified', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(5),
          supabaseAdmin
            .from('sensitive_userdata')
            .select(LEADERBOARD_COLS)
            .neq('username', 'glenn')
            .order('rank', { ascending: true, nullsFirst: false })
            .limit(10),
        ]);
        return {
          freeFireGameRes,
          streamsRes,
          editorsRes,
          designersRes,
          orgsRes,
          leaderboardRes,
        };
      }),
    ]);

    const {
      freeFireGameRes,
      streamsRes,
      editorsRes,
      designersRes,
      orgsRes,
      leaderboardRes,
    } = sharedExplore;

    // Hydrate posts with author profiles & liked status
    const rawPosts = (postsRes.error ? [] : (postsRes.data ?? [])) as Record<
      string,
      unknown
    >[];
    const authorIds = Array.from(
      new Set(
        rawPosts
          .map((p) => p.user_id?.toString())
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const postIds = rawPosts
      .map((p) => p.id?.toString())
      .filter((id): id is string => Boolean(id));

    const pollIds = rawPosts
      .filter((p) => p.poll_data && typeof p.poll_data === 'object')
      .map((p) => String(p.id ?? ''))
      .filter(Boolean);

    const [authorsRes, likesRes, pollVotesRes] = await Promise.all([
      authorIds.length > 0
        ? supabaseAdmin
            .from('sensitive_userdata')
            .select(
              'id, name, username, avatarurl, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
            )
            .in('id', authorIds)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
      postIds.length > 0
        ? supabaseAdmin
            .from('community_likes')
            .select('message_id')
            .eq('user_id', userId)
            .in('message_id', postIds)
        : Promise.resolve({ data: [] as Array<{ message_id: string | null }> }),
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

    const authorsById = new Map<string, Record<string, unknown>>();
    for (const u of authorsRes.data ?? []) {
      const row = u as Record<string, unknown>;
      if (row.id) authorsById.set(String(row.id), row);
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

    const posts = rawPosts.map((post) => {
      const base: Record<string, unknown> = {
        ...post,
        author: post.user_id
          ? (authorsById.get(String(post.user_id)) ?? null)
          : null,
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
        poll.results_public !== false ||
        String(post.user_id ?? '') === userId;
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
      .map((l) => (l.message_id ? String(l.message_id) : null))
      .filter((id): id is string => Boolean(id));

    // Normalize live streams (ignore missing table errors gracefully)
    const streams = streamsRes.error
      ? []
      : (streamsRes.data ?? []).map((stream) => {
          const rawUrl = String(stream.stream_url ?? '');
          const videoId = extractYouTubeVideoId(rawUrl);
          return {
            id: stream.id,
            stream_url: rawUrl,
            thumbnail_url: videoId
              ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`
              : null,
            youtube_video_id: videoId,
            display: stream.display,
            display_order: stream.display_order ?? 0,
            created_at: stream.created_at,
          };
        });

    // Add live presence flag to top 10 leaderboard rows
    const leaderboard = (leaderboardRes.error ? [] : (leaderboardRes.data ?? []))
      .filter((u) => String(u.username ?? '').trim().toLowerCase() !== 'glenn')
      .map((u) => {
        const row = u as Record<string, unknown>;
        const lastSeenRaw = row.lastseen ? String(row.lastseen) : '';
        const lastSeenMs = lastSeenRaw ? Date.parse(lastSeenRaw) : NaN;
        const ageMinutes = Number.isFinite(lastSeenMs)
          ? Math.max(0, (nowMs - lastSeenMs) / 60_000)
          : Infinity;
        return {
          ...row,
          is_currently_online: row.isonline === true && ageMinutes < 4,
        };
      });

    return NextResponse.json(
      {
        ok: true,
        apiVersion: 'v3',
        data: {
          bootstrap: {
            user: userRes.error ? null : (userRes.data ?? null),
            freeFireGameId: freeFireGameRes.error
              ? null
              : (freeFireGameRes.data?.id ?? null),
          },
          posts,
          likedPostIds,
          streams,
          editors: editorsRes.error ? [] : (editorsRes.data ?? []),
          designers: designersRes.error ? [] : (designersRes.data ?? []),
          organizations: orgsRes.error ? [] : (orgsRes.data ?? []),
          leaderboard,
        },
      },
      {
        headers: {
          'Cache-Control': 'private, max-age=15, stale-while-revalidate=30',
        },
      },
    );
  } catch (err) {
    console.error('[api-v3/explore] GET error:', err);
    return NextResponse.json(
      {
        error: 'Failed to load explore bundle',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
