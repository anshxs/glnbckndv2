import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { readJsonBody } from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type ClaimBody = {
  task_key?: unknown;
};

const ALLOWED_BODY_KEYS = new Set(['task_key']);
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
  'rate_glenn_playstore',
]);

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiV2Auth(request);
    if (auth.response) return auth.response;

    const parsedData = await readJsonBody<ClaimBody>(request);
    const parsed = { data: parsedData };
const maintenanceResponse = await blockApiV2IfMaintenance();
    if (maintenanceResponse) return maintenanceResponse;

    if (
      !Object.keys(parsed.data as Record<string, unknown>).every((key) =>
        ALLOWED_BODY_KEYS.has(key),
      )
    ) {
      return NextResponse.json(
        { error: 'Invalid request', message: 'Unsupported task fields.' },
        { status: 400 },
      );
    }

    const taskKey = parsed.data.task_key?.toString().trim();
    if (!taskKey || !ALLOWED_TASK_KEYS.has(taskKey)) {
      return NextResponse.json(
        { error: 'Invalid task', message: 'Choose a valid earn task.' },
        { status: 400 },
      );
    }

    if (taskKey === 'rate_glenn_playstore') {
      const { data: existing } = await supabaseAdmin
        .from('user_task_reward_claims')
        .select('id')
        .eq('user_id', auth.user.id)
        .eq('task_key', 'rate_glenn_playstore')
        .maybeSingle();

      if (existing) {
        return NextResponse.json({
          apiVersion: 'v2',
          authenticated: true,
          data: {
            task_key: 'rate_glenn_playstore',
            reward_amount: 50,
            claimed_now: false,
            eligible_now: false,
            message: 'This reward was already claimed.',
          },
          userId: auth.user.id,
        });
      }

      await supabaseAdmin.from('user_task_reward_claims').insert({
        user_id: auth.user.id,
        task_key: 'rate_glenn_playstore',
        reward_amount: 50,
        source_table: 'earn_tasks',
      });

      try {
        await supabaseAdmin.rpc('credit_task_reward', {
          p_user_id: auth.user.id,
          p_reward: 50,
        });
      } catch (_) {
        const { data: w } = await supabaseAdmin
          .from('wallets')
          .select('balance')
          .eq('user_id', auth.user.id)
          .maybeSingle();
        const currentBal = (w?.balance as number) ?? 0;
        await supabaseAdmin
          .from('wallets')
          .update({ balance: currentBal + 50 })
          .eq('user_id', auth.user.id);
      }

      return NextResponse.json({
        apiVersion: 'v2',
        authenticated: true,
        data: {
          task_key: 'rate_glenn_playstore',
          reward_amount: 50,
          claimed_now: true,
          eligible_now: true,
          message: 'Reward claimed. You earned 50 gems!',
        },
        userId: auth.user.id,
      });
    }

    const { data, error } = await supabaseAdmin.rpc(
      'claim_earn_task_reward_for_user',
      {
        p_user_id: auth.user.id,
        p_task_key: taskKey,
      },
    );

    if (error || !data) {
      return NextResponse.json(
        {
          error: 'Claim failed',
          message: error?.message ?? 'Unable to claim task reward.',
        },
        { status: 400 },
      );
    }

    return NextResponse.json({
      apiVersion: 'v2',
      authenticated: true,
      data,
      userId: auth.user.id,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Claim failed',
        message:
          error instanceof Error
            ? error.message
            : 'Unable to claim task reward.',
      },
      { status: 400 },
    );
  }
}
