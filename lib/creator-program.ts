import { supabaseAdmin } from '@/lib/supabase';

export const CREATOR_MIN_FOLLOWERS = 100;
export const CREATOR_MIN_VERIFIED_VIEWS_30D = 5000;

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
  isEligible: boolean;
  isEnrolled: boolean;
  applicationStatus: string | null;
  appliedAt: string | null;
  creatorJoinedAt: string | null;
};

/**
 * Computes Creator Program eligibility and application status strictly on the server
 * from authoritative Supabase tables (`followers`, `sparks_videos`, `sparks_video_views`).
 */
export async function getCreatorProgramStatus(
  userId: string,
): Promise<CreatorProgramStatusData> {
  const thirtyDaysAgoIso = new Date(
    Date.now() - 30 * 24 * 60 * 60 * 1000,
  ).toISOString();

  const [followersRes, videosRes, profileRes, applicationRes] =
    await Promise.all([
      supabaseAdmin
        .from('followers')
        .select('id', { count: 'exact', head: true })
        .eq('following_id', userId),
      supabaseAdmin
        .from('sparks_videos')
        .select('id')
        .eq('creator_id', userId)
        .eq('status', 'active')
        .eq('moderation_status', 'approved'),
      supabaseAdmin
        .from('sensitive_userdata')
        .select('is_creator, is_bluetick, creator_joined_at')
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
  const videoIds = (videosRes.data ?? [])
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  let verifiedViews30d = 0;
  if (videoIds.length > 0) {
    // Count only non-self views in the last 30 days with >= 3s watch time or completion
    const viewsRes = await supabaseAdmin
      .from('sparks_video_views')
      .select('id', { count: 'exact', head: true })
      .in('video_id', videoIds)
      .neq('user_id', userId)
      .gte('ended_at', thirtyDaysAgoIso)
      .or('watched_ms.gte.3000,completed.eq.true');

    if (viewsRes.error) throw viewsRes.error;
    verifiedViews30d = viewsRes.count ?? 0;
  }

  // If creator_program_applications table is not yet migrated, treat as no application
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

  return {
    followersCount,
    followersRequired: CREATOR_MIN_FOLLOWERS,
    verifiedViews30d,
    viewsRequired: CREATOR_MIN_VERIFIED_VIEWS_30D,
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
