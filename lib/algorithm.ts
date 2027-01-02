import { supabaseAdmin } from './supabase';
import { SparkVideoRecord } from './types';
import { resolveVideoPlaybackUrl } from './r2-utils';

/**
 * Extracts hashtags from caption text.
 * E.g., "Check this clutch in #BGMI with #headshot!" -> ['bgmi', 'headshot']
 */
export function extractHashtags(caption?: string | null): string[] {
  if (!caption) return [];
  const regex = /#([a-zA-Z0-9_\-]+)/g;
  const matches = caption.match(regex);
  if (!matches) return [];

  const tags = matches
    .map((tag) => tag.substring(1).toLowerCase().trim())
    .filter((tag) => tag.length >= 1 && tag.length <= 50);

  return Array.from(new Set(tags));
}

/**
 * Adjusts user's interest affinity in sparks_user_interests for tags and category.
 * Delta can be positive (e.g. +0.08 on full watch, +0.10 on like, +0.15 on share)
 * or negative (e.g. -0.04 on quick skip, -0.25 on not_interested/report).
 */
export async function adjustUserInterests(
  userId: string,
  tags: string[],
  category: string | null,
  delta: number
) {
  if (!userId || delta === 0) return;

  const targets = new Set<string>();
  if (category) targets.add(category.toLowerCase().trim());
  tags.forEach((t) => targets.add(t.toLowerCase().trim()));

  for (const interest of targets) {
    if (!interest) continue;
    try {
      // Fetch current weight or default to 0.5
      const { data: existing } = await supabaseAdmin
        .from('sparks_user_interests')
        .select('weight')
        .eq('user_id', userId)
        .eq('interest', interest)
        .maybeSingle();

      const currentWeight = existing ? existing.weight : 0.5;
      const newWeight = Math.min(1.0, Math.max(0.0, currentWeight + delta));

      await supabaseAdmin.from('sparks_user_interests').upsert(
        {
          user_id: userId,
          interest,
          weight: newWeight,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,interest' }
      );
    } catch (err) {
      console.error(`[Interest Update Error] Failed for interest ${interest}:`, err);
    }
  }
}

/**
 * Records impressions in sparks_video_impressions so that the user
 * is not repeatedly served the same videos in upcoming feed fetches.
 */
export async function recordImpressions(userId: string, videoIds: string[]) {
  if (!userId || videoIds.length === 0) return;

  const rows = videoIds.map((video_id) => ({
    user_id: userId,
    video_id,
    shown_at: new Date().toISOString(),
    watch_ms: 0,
  }));

  try {
    await supabaseAdmin.from('sparks_video_impressions').insert(rows);
  } catch (err) {
    console.error('[Impression Error] Failed to log impressions:', err);
  }
}

/**
 * Fetches public, active, approved Sparks (including already-seen older ones)
 * while still excluding videos the user explicitly reported.
 * Paginates across the full catalog and wraps around when offset exceeds total count.
 */
async function fetchBackfillVideos({
  category,
  excludeIds,
  reportedIds,
  limit,
  offset,
}: {
  category?: string | null;
  excludeIds: Set<string>;
  reportedIds: Set<string>;
  limit: number;
  offset: number;
}): Promise<any[]> {
  if (limit <= 0) return [];

  const skipIds = new Set<string>([...excludeIds, ...reportedIds]);

  const buildBase = () => {
    let q = supabaseAdmin
      .from('sparks_videos')
      .select('*, metrics:sparks_video_metrics(*)')
      .eq('status', 'active')
      .eq('moderation_status', 'approved')
      .eq('visibility', 'public');
    if (category) {
      q = q.ilike('category', category.trim());
    }
    return q;
  };

  const countQuery = (() => {
    let q = supabaseAdmin
      .from('sparks_videos')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'active')
      .eq('moderation_status', 'approved')
      .eq('visibility', 'public');
    if (category) {
      q = q.ilike('category', category.trim());
    }
    return q;
  })();

  const { count } = await countQuery;
  const totalCount = typeof count === 'number' && count > 0 ? count : 0;
  if (totalCount === 0) return [];

  const safeOffset = offset >= 0 ? offset % totalCount : 0;
  const fetchWindow = Math.min(totalCount, limit + Math.min(skipIds.size, 30));

  const picked: any[] = [];
  const pickedIds = new Set<string>();

  const collectFromRange = async (from: number, len: number) => {
    if (len <= 0 || picked.length >= limit) return;
    const { data, error } = await buildBase()
      .order('created_at', { ascending: false })
      .range(from, from + len - 1);
    if (error || !data) return;
    for (const v of data) {
      const vid = String(v.id);
      if (skipIds.has(vid) || pickedIds.has(vid)) continue;
      pickedIds.add(vid);
      picked.push(v);
      if (picked.length >= limit) break;
    }
  };

  await collectFromRange(safeOffset, fetchWindow);

  // Wrap back to the beginning if we hit the end of the catalog before filling `limit`
  if (picked.length < limit && safeOffset > 0) {
    await collectFromRange(0, Math.min(safeOffset, fetchWindow));
  }

  return picked;
}

/**
 * Builds and ranks personalized Sparks feed for an authenticated user.
 */
export async function fetchPersonalizedFeed({
  userId,
  category,
  limit = 10,
  page = 0,
}: {
  userId: string;
  category?: string | null;
  limit?: number;
  page?: number;
}): Promise<SparkVideoRecord[]> {
  const actualLimit = Math.min(Math.max(limit, 1), 30);
  const safePage = Math.max(0, Number.isFinite(page) ? Math.trunc(page) : 0);
  const offset = safePage * actualLimit;

  // Fetch user's reported videos once so backfill never resurfaces reported content
  const reportedIds = new Set<string>();
  if (userId) {
    try {
      const { data: repRows } = await supabaseAdmin
        .from('sparks_video_reports')
        .select('video_id')
        .eq('user_id', userId);
      repRows?.forEach((r) => {
        if (r.video_id) reportedIds.add(String(r.video_id));
      });
    } catch {
      // Non-fatal
    }
  }

  // Try calling the PostgreSQL stored procedure get_personalized_sparks_feed if available
  if (userId) {
    try {
      const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc(
        'get_personalized_sparks_feed',
        {
          p_user_id: userId,
          p_category: category || null,
          p_limit: actualLimit,
          p_offset: offset,
        }
      );

      if (!rpcError && Array.isArray(rpcData) && rpcData.length > 0) {
        const rpcEnriched = await enrichVideoRecords(rpcData, userId);
        // Record impressions asynchronously for fresh RPC recommendations
        recordImpressions(
          userId,
          rpcEnriched.map((v) => v.id)
        );

        if (rpcEnriched.length >= actualLimit) {
          return enforceFeedDiversity(rpcEnriched);
        }

        // Top up remaining slots with older/already-seen Sparks so feed doesn't end early
        const needed = actualLimit - rpcEnriched.length;
        const backfillRaw = await fetchBackfillVideos({
          category,
          excludeIds: new Set(rpcEnriched.map((v) => v.id)),
          reportedIds,
          limit: needed,
          offset: 0,
        });
        const backfillEnriched = await enrichVideoRecords(backfillRaw, userId);
        return enforceFeedDiversity([...rpcEnriched, ...backfillEnriched]);
      }
    } catch (rpcErr) {
      console.warn('[Feed RPC fallback] Stored procedure unavailable or error, falling back to app query:', rpcErr);
    }
  }

  // Application-level algorithm query fallback
  // 1. Get IDs of videos user has already seen in the last 7 days (or reported)
  let excludedIds: string[] = [];
  let userInterestsMap: Map<string, number> = new Map();
  let userGameIds: Set<string> = new Set();

  if (userId) {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const [impressionsRes, viewsRes, interestsRes, userProfileRes] = await Promise.all([
      supabaseAdmin
        .from('sparks_video_impressions')
        .select('video_id')
        .eq('user_id', userId)
        .gte('shown_at', sevenDaysAgo),
      supabaseAdmin
        .from('sparks_video_views')
        .select('video_id')
        .eq('user_id', userId)
        .gte('started_at', sevenDaysAgo),
      supabaseAdmin.from('sparks_user_interests').select('interest, weight').eq('user_id', userId),
      supabaseAdmin.from('sensitive_userdata').select('selected_game_ids').eq('id', userId).maybeSingle(),
    ]);

    const seenSet = new Set<string>(reportedIds);
    impressionsRes.data?.forEach((r) => seenSet.add(r.video_id));
    viewsRes.data?.forEach((r) => seenSet.add(r.video_id));
    excludedIds = Array.from(seenSet);

    interestsRes.data?.forEach((r) => {
      userInterestsMap.set(r.interest.toLowerCase(), r.weight);
    });

    // Parse games the user plays from sensitive_userdata
    if (userProfileRes.data?.selected_game_ids) {
      const raw = userProfileRes.data.selected_game_ids;
      if (Array.isArray(raw)) {
        raw.forEach((g: any) => userGameIds.add(String(g).trim().toLowerCase()));
      } else if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            parsed.forEach((g: any) => userGameIds.add(String(g).trim().toLowerCase()));
          }
        } catch {
          raw.split(',').forEach((g: string) => userGameIds.add(g.trim().toLowerCase()));
        }
      }
    }
  }

  // 2. Fetch unseen candidates first
  let query = supabaseAdmin
    .from('sparks_videos')
    .select(`
      *,
      metrics:sparks_video_metrics(*)
    `)
    .eq('status', 'active')
    .eq('moderation_status', 'approved')
    .eq('visibility', 'public');

  if (category) {
    query = query.ilike('category', category.trim());
  }

  if (excludedIds.length > 0) {
    query = query.not('id', 'in', `(${excludedIds.slice(0, 100).join(',')})`);
  }

  const candidateLimit = Math.max(actualLimit * 6, offset + actualLimit);
  query = query.order('created_at', { ascending: false }).limit(candidateLimit);

  const { data: candidates, error } = await query;
  if (error || !candidates || candidates.length === 0) {
    // All recent videos were seen (or query errored): paginate across ALL public Sparks including old seen ones
    const fallbackVideos = await fetchBackfillVideos({
      category,
      excludeIds: new Set(),
      reportedIds,
      limit: actualLimit,
      offset,
    });
    if (fallbackVideos.length === 0) return [];
    const enrichedFallback = await enrichVideoRecords(fallbackVideos, userId);
    return enforceFeedDiversity(enrichedFallback);
  }

  // 3. Score candidates using composite algorithm with Game Priority
  const now = Date.now();
  const scored = candidates.map((video) => {
    const metrics = Array.isArray(video.metrics) ? video.metrics[0] : video.metrics;

    // Quality Score (0 to 1)
    const completionRate = metrics?.completion_rate ?? 0;
    const shareRate = metrics?.share_rate ?? 0;
    const saveRate = metrics?.save_rate ?? 0;
    const likeRate = metrics?.like_rate ?? 0;
    const skipRate = metrics?.skip_rate ?? 0;

    const qualityScore = Math.max(
      0,
      completionRate * 0.3 + shareRate * 0.3 + saveRate * 0.2 + likeRate * 0.2 - skipRate * 0.2
    );

    // Freshness decay: 72 hour half-life
    const ageSeconds = Math.max(0, (now - new Date(video.created_at).getTime()) / 1000);
    const freshnessScore = Math.exp(-0.693 * (ageSeconds / 259200));

    // Cold-start exploration boost for fresh uploads (<50 views)
    const explorationScore = (video.view_count || 0) < 50 ? 0.35 : 0.0;

    // Personal general interest affinity score
    let affinityScore = 0.1;
    if (userId && userInterestsMap.size > 0) {
      if (video.category && userInterestsMap.has(video.category.toLowerCase())) {
        affinityScore += userInterestsMap.get(video.category.toLowerCase())! * 0.5;
      }
    }

    // Game Match score: HIGH PRIORITY (0 to 1)
    let gameMatchScore = 0.0;
    if (userGameIds.size > 0) {
      const videoGameIds: string[] = Array.isArray(video.game_ids)
        ? video.game_ids
        : typeof video.game_ids === 'string'
          ? [video.game_ids]
          : [];

      const hasGameMatch = videoGameIds.some((gid: string) =>
        userGameIds.has(String(gid).trim().toLowerCase())
      );
      if (hasGameMatch) {
        gameMatchScore = 1.0;
      }
    }

    // Final Composite Score:
    // 35% Game Affinity (HIGHLY PRIORITIZED for games user plays)
    // 25% Personal Category & Tag Affinity
    // 20% Video Quality (Completion / Shares)
    // 15% Freshness Decay
    // 5% Cold-Start Exploration
    const finalScore =
      gameMatchScore * 0.35 +
      affinityScore * 0.25 +
      qualityScore * 0.20 +
      freshnessScore * 0.15 +
      explorationScore * 0.05;

    return {
      ...video,
      _finalScore: finalScore,
    };
  });

  // Sort descending by final score
  scored.sort((a, b) => b._finalScore - a._finalScore);

  const selected = scored.slice(offset, offset + actualLimit);

  // Enrich unseen items with creator profile, tags, and like/save status
  const enriched = await enrichVideoRecords(selected, userId);

  // Record impressions ONLY for newly served unseen videos
  if (userId && enriched.length > 0) {
    recordImpressions(
      userId,
      enriched.map((v) => v.id)
    );
  }

  // Backfill remaining slots with older/already-seen Sparks (paginated & wrapping) so the feed never ends early
  if (enriched.length < actualLimit) {
    const needed = actualLimit - enriched.length;
    const backfillOffset = enriched.length === 0 ? offset : 0;
    const backfillRaw = await fetchBackfillVideos({
      category,
      excludeIds: new Set(enriched.map((v) => v.id)),
      reportedIds,
      limit: needed,
      offset: backfillOffset,
    });
    const backfillEnriched = await enrichVideoRecords(backfillRaw, userId);
    return enforceFeedDiversity([...enriched, ...backfillEnriched]);
  }

  return enforceFeedDiversity(enriched);
}

/**
 * Enriches video items with creator details from sensitive_userdata,
 * video tags, and whether the current user liked or saved the video.
 */
export async function enrichVideoRecords(
  videos: any[],
  userId?: string | null
): Promise<SparkVideoRecord[]> {
  if (videos.length === 0) return [];

  const videoIds = videos.map((v) => v.id);
  const creatorIds = Array.from(new Set(videos.map((v) => v.creator_id)));
  const orgIds = Array.from(
    new Set(videos.map((v) => v.organization_id).filter((id): id is string => typeof id === 'string' && id.length > 0))
  );

  // Batch queries
  const [creatorsRes, orgsRes, tagsRes, userLikesRes, userSavesRes] = await Promise.all([
    supabaseAdmin
      .from('sensitive_userdata')
      .select('id, username, name, avatarurl, is_bluetick, is_redtick')
      .in('id', creatorIds),
    orgIds.length > 0
      ? supabaseAdmin
          .from('organizations')
          .select('id, name, logo_url, is_verified')
          .in('id', orgIds)
      : Promise.resolve({ data: [] }),
    supabaseAdmin.from('sparks_video_tags').select('video_id, tag').in('video_id', videoIds),
    userId
      ? supabaseAdmin
          .from('sparks_video_likes')
          .select('video_id')
          .eq('user_id', userId)
          .in('video_id', videoIds)
      : Promise.resolve({ data: [] }),
    userId
      ? supabaseAdmin
          .from('sparks_video_saves')
          .select('video_id')
          .eq('user_id', userId)
          .in('video_id', videoIds)
      : Promise.resolve({ data: [] }),
  ]);

  const creatorMap = new Map<string, any>();
  creatorsRes.data?.forEach((c) => creatorMap.set(c.id, c));

  const orgMap = new Map<string, any>();
  orgsRes.data?.forEach((o: any) => orgMap.set(o.id, o));

  const tagsMap = new Map<string, string[]>();
  tagsRes.data?.forEach((t) => {
    const list = tagsMap.get(t.video_id) || [];
    list.push(t.tag);
    tagsMap.set(t.video_id, list);
  });

  const likedSet = new Set<string>();
  userLikesRes.data?.forEach((l) => likedSet.add(l.video_id));

  const savedSet = new Set<string>();
  userSavesRes.data?.forEach((s) => savedSet.add(s.video_id));

  const resolvedVideos = await Promise.all(
    videos.map(async (v) => {
      let resolvedUrl = v.video_url;
      try {
        resolvedUrl = await resolveVideoPlaybackUrl(v.video_url);
      } catch (err) {
        console.error('[Playback URL Resolve Error]:', err);
      }

      return {
        id: v.id,
        creator_id: v.creator_id,
        organization_id: v.organization_id || null,
        organization: v.organization_id ? orgMap.get(v.organization_id) || null : null,
        video_url: resolvedUrl,
        thumbnail_url: v.thumbnail_url,
        caption: v.caption,
        duration_ms: v.duration_ms ?? 0,
        category: v.category,
        audio_id: v.audio_id,
        visibility: v.visibility,
        status: v.status,
        moderation_status: v.moderation_status,
        view_count: v.view_count ?? 0,
        like_count: v.like_count ?? 0,
        comment_count: v.comment_count ?? 0,
        share_count: v.share_count ?? 0,
        save_count: v.save_count ?? 0,
        created_at: v.created_at,
        updated_at: v.updated_at,
        creator: creatorMap.get(v.creator_id) || null,
        tags: tagsMap.get(v.id) || [],
        is_liked: likedSet.has(v.id) || v.is_liked === true,
        is_saved: savedSet.has(v.id) || v.is_saved === true,
      };
    })
  );

  return resolvedVideos;
}

/**
 * Diversity & Anti-Fatigue Filter:
 * Ensures users do not see two consecutive videos from the same creator.
 */
function enforceFeedDiversity(videos: SparkVideoRecord[]): SparkVideoRecord[] {
  if (videos.length <= 2) return videos;

  const result: SparkVideoRecord[] = [];
  const deferred: SparkVideoRecord[] = [];

  for (const video of videos) {
    const prev = result[result.length - 1];
    if (prev && prev.creator_id === video.creator_id) {
      // Defer same-creator video to avoid back-to-back repetition
      deferred.push(video);
    } else {
      result.push(video);
      // Try to re-inject deferred item if creator differs
      if (deferred.length > 0) {
        const nextDeferredIdx = deferred.findIndex((d) => d.creator_id !== video.creator_id);
        if (nextDeferredIdx !== -1) {
          result.push(deferred.splice(nextDeferredIdx, 1)[0]);
        }
      }
    }
  }

  return [...result, ...deferred];
}
