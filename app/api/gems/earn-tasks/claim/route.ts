import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ALLOWED_TASK_KEYS = new Set([
  'daily_watch_like_spark',
  'daily_like_post',
  'daily_dm_friend',
  'daily_world_chat_message',
  'first_spark_post',
  'first_community_post',
  'team_builder_profile',
  'first_follow_user',
  'follow_glenn_instagram',
  'follow_glenn_youtube',
  'follow_whatsapp_channel',
]);

/**
 * POST /api/gems/earn-tasks/claim
 * Claims an earn task reward for the authenticated user.
 * Body: { task_key: string }
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to claim reward.');
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid JSON request body.');
  }

  const taskKey = body?.task_key?.toString().trim();
  if (!taskKey || !ALLOWED_TASK_KEYS.has(taskKey)) {
    return jsonError('Choose a valid earn task.', 400);
  }

  try {
    const { data, error } = await supabaseAdmin.rpc(
      'claim_earn_task_reward_for_user',
      {
        p_user_id: authUser.id,
        p_task_key: taskKey,
      }
    );

    if (error || !data) {
      return jsonError(error?.message ?? 'Unable to claim task reward.', 400);
    }

    return jsonSuccess(data);
  } catch (err: any) {
    return jsonError(err?.message || 'Failed to claim task reward.', 500);
  }
}

