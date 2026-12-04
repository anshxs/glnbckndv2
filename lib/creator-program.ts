import { supabaseAdmin } from '@/lib/supabase';

export const CREATOR_MIN_FOLLOWERS = 100;
export const CREATOR_MIN_VERIFIED_VIEWS_30D = 5000;
export const CREATOR_BASE_GEMS_PER_VIEW = 0.02; // 2 gems per 100 verified unique views

export type CreatorApplicationRecord = {
  id: string;
  status: string;
  created_at: string | null;
  reviewed_at: string | null;
};

export type CreatorProgramStatusData = {
  followersCount: number;
  followersRequired: number;
  verifiedViews30d: number;
  viewsRequired: number;
  totalVerifiedUniqueViews: number;
  totalSparks: number;
  totalLikes: number;
  totalShares: number;
  totalSaves: number;
  totalGemsEarned: number;
  estimatedPendingGems: number;
  lastPayoutAt: string | null;
  isEligible: boolean;
  isEnrolled: boolean;
  applicationStatus: string | null;
  appliedAt: string | null;
  creatorJoinedAt: string | null;
};

export type CreatorRevenueComputation = {
  totalVerifiedUniqueViews: number;
  verifiedViews30d: number;
  unpaidViews: number;
  engagementRate: number;
  gemsAwarded: number;
};

export function calculateCreatorRevenueGems(params: {
  unpaidViews: number;
  totalVerifiedUniqueViews: number;
  totalLikes: number;
  totalShares: number;
  totalSaves: number;
}): { gems: number; engagementRate: number } {
  const {
    unpaidViews,
    totalVerifiedUniqueViews,
    totalLikes,
    totalShares,
    totalSaves,
  } = params;

  if (unpaidViews <= 0 || totalVerifiedUniqueViews <= 0) {
    return { gems: 0, engagementRate: 0 };
  }

  const engagementScore =
    (totalLikes + totalShares * 2 + totalSaves * 2) /
    Math.max(1, totalVerifiedUniqueViews);
  const multiplier = 1.0 + Math.min(0.5, engagementScore * 2.5);
  const gems = Math.floor(unpaidViews * CREATOR_BASE_GEMS_PER_VIEW * multiplier);

  return {
    gems: Math.max(0, gems),
    engagementRate: Number(engagementScore.toFixed(4)),
  };
}

/**
 * Computes Creator Program eligibility, all-time Sparks metrics, and revenue
 * strictly on the server from authoritative Supabase tables.
 */
export async function getCreatorProgramStatus(
  userId: string,
): Promise<CreatorProgramStatusData> {
  const thirtyDaysAgoMs = Date.now() - 30 * 24 * 60 * 60 * 1000;

  const [followersRes, videosRes, profileRes, applicationRes] =
    await Promise.all([
      supabaseAdmin
        .from('followers')
        .select('id', { count: 'exact', head: true })
        .eq('following_id', userId),
      supabaseAdmin
        .from('sparks_videos')
        .select('id, like_count, share_count, save_count')
        .eq('creator_id', userId)
        .eq('status', 'active')
        .eq('moderation_status', 'approved'),
      supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'is_creator, is_bluetick, creator_joined_at, creator_total_gems_earned, creator_last_paid_views, creator_last_payout_at',
        )
        .eq('id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('creator_program_applications')
        .select('id, status, created_at, reviewed_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

  if (followersRes.error) throw followersRes.error;
  if (videosRes.error) throw videosRes.error;

  const followersCount = followersRes.count ?? 0;
  const videos = videosRes.data ?? [];
  const videoIds = videos
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  let totalLikes = 0;
  let totalShares = 0;
  let totalSaves = 0;
  for (const video of videos) {
    totalLikes += Number(video.like_count ?? 0);
    totalShares += Number(video.share_count ?? 0);
    totalSaves += Number(video.save_count ?? 0);
  }

  let verifiedViews30d = 0;
  let totalVerifiedUniqueViews = 0;

  if (videoIds.length > 0) {
    const viewsRes = await supabaseAdmin
      .from('sparks_video_views')
      .select('video_id, user_id, ended_at')
      .in('video_id', videoIds)
      .neq('user_id', userId)
      .or('watched_ms.gte.3000,completed.eq.true');

    if (viewsRes.error) throw viewsRes.error;

    const uniqueAllTime = new Set<string>();
    const unique30d = new Set<string>();

    for (const view of viewsRes.data ?? []) {
      const key = `${view.video_id}:${view.user_id}`;
      uniqueAllTime.add(key);
      const endedMs = view.ended_at ? Date.parse(view.ended_at) : 0;
      if (endedMs >= thirtyDaysAgoMs) {
        unique30d.add(key);
      }
    }

    totalVerifiedUniqueViews = uniqueAllTime.size;
    verifiedViews30d = unique30d.size;
  }

  const application =
    !applicationRes.error && applicationRes.data
      ? (applicationRes.data as CreatorApplicationRecord)
      : null;

  const isCreatorFlag = Boolean(profileRes.data?.is_creator);
  const applicationStatus = application?.status ?? null;
  const isEnrolled = isCreatorFlag || applicationStatus === 'approved';
  const isEligible =
    followersCount >= CREATOR_MIN_FOLLOWERS &&
    verifiedViews30d >= CREATOR_MIN_VERIFIED_VIEWS_30D;

  const totalGemsEarned = Number(
    profileRes.data?.creator_total_gems_earned ?? 0,
  );
  const lastPaidViews = Number(profileRes.data?.creator_last_paid_views ?? 0);
  const unpaidViews = Math.max(0, totalVerifiedUniqueViews - lastPaidViews);
  const { gems: estimatedPendingGems } = calculateCreatorRevenueGems({
    unpaidViews,
    totalVerifiedUniqueViews,
    totalLikes,
    totalShares,
    totalSaves,
  });

  return {
    followersCount,
    followersRequired: CREATOR_MIN_FOLLOWERS,
    verifiedViews30d,
    viewsRequired: CREATOR_MIN_VERIFIED_VIEWS_30D,
    totalVerifiedUniqueViews,
    totalSparks: videos.length,
    totalLikes,
    totalShares,
    totalSaves,
    totalGemsEarned,
    estimatedPendingGems: isEnrolled ? estimatedPendingGems : 0,
    lastPayoutAt:
      (profileRes.data?.creator_last_payout_at as string | null | undefined) ??
      null,
    isEligible,
    isEnrolled,
    applicationStatus: isEnrolled ? 'approved' : applicationStatus,
    appliedAt: application?.created_at ?? null,
    creatorJoinedAt:
      (profileRes.data?.creator_joined_at as string | null | undefined) ??
      application?.reviewed_at ??
      null,
  };
}
