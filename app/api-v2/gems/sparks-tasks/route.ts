import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const TASK_DAILY_WATCH_LIKE = 'daily_watch_like_spark';
const TASK_FIRST_POST = 'first_spark_post';

function indiaTodayKey(): string {
  const ist = new Date(Date.now() + (5 * 60 + 30) * 60 * 1000);
  const y = ist.getUTCFullYear().toString().padStart(4, '0');
  const m = (ist.getUTCMonth() + 1).toString().padStart(2, '0');
  const d = ist.getUTCDate().toString().padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const today = indiaTodayKey();
  const { searchParams } = new URL(request.url);
  const checkPostedOnly = searchParams.get('checkPosted') === 'true';

  if (checkPostedOnly) {
    const { data } = await supabaseAdmin
      .from('sparks_videos')
      .select('id')
      .eq('creator_id', userId)
      .limit(1)
      .maybeSingle();

    return NextResponse.json({ ok: true, hasPosted: data != null });
  }

  let dailyClaimed = false;
  let dailyEligible = false;

  const { data: dailyClaimRow } = await supabaseAdmin
    .from('user_daily_task_reward_claims')
    .select('id')
    .eq('user_id', userId)
    .eq('task_key', TASK_DAILY_WATCH_LIKE)
    .eq('claim_date', today)
    .maybeSingle();

  if (dailyClaimRow != null) {
    dailyClaimed = true;
  } else {
    const { data: viewRows } = await supabaseAdmin
      .from('sparks_video_views')
      .select('video_id, watched_ms')
      .eq('user_id', userId)
      .gte('watched_ms', 10000)
      .limit(10);

    const videoIds = (viewRows ?? [])
      .map((r) => r.video_id?.toString())
      .filter((id): id is string => Boolean(id));

    if (videoIds.length > 0) {
      const { data: likeRows } = await supabaseAdmin
        .from('sparks_video_likes')
        .select('video_id')
        .eq('user_id', userId)
        .in('video_id', videoIds)
        .limit(1);

      if ((likeRows?.length ?? 0) > 0) {
        dailyEligible = true;
      }
    }
  }

  let firstPostClaimed = false;
  let firstPostEligible = false;

  const { data: firstPostClaimRow } = await supabaseAdmin
    .from('user_task_reward_claims')
    .select('id')
    .eq('user_id', userId)
    .eq('task_key', TASK_FIRST_POST)
    .maybeSingle();

  if (firstPostClaimRow != null) {
    firstPostClaimed = true;
  } else {
    const { data: videoRow } = await supabaseAdmin
      .from('sparks_videos')
      .select('id')
      .eq('creator_id', userId)
      .limit(1)
      .maybeSingle();
    firstPostEligible = videoRow != null;
  }

  return NextResponse.json({
    ok: true,
    data: [
      {
        task_key: TASK_DAILY_WATCH_LIKE,
        claimed: dailyClaimed,
        eligible: dailyEligible,
      },
      {
        task_key: TASK_FIRST_POST,
        claimed: firstPostClaimed,
        eligible: firstPostEligible,
      },
    ],
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const body = await readJsonBody<{ task_key?: string }>(request);
  const taskKey = body.task_key?.trim();
  const today = indiaTodayKey();

  if (taskKey === TASK_DAILY_WATCH_LIKE) {
    const reward = 5;
    const { data: existing } = await supabaseAdmin
      .from('user_daily_task_reward_claims')
      .select('id')
      .eq('user_id', userId)
      .eq('task_key', TASK_DAILY_WATCH_LIKE)
      .eq('claim_date', today)
      .maybeSingle();

    if (existing) {
      return NextResponse.json({
        ok: true,
        data: {
          task_key: TASK_DAILY_WATCH_LIKE,
          reward_amount: reward,
          claimed_now: false,
          eligible_now: false,
          message: 'Already claimed today. Come back tomorrow!',
        },
      });
    }

    const { error: insertErr } = await supabaseAdmin
      .from('user_daily_task_reward_claims')
      .insert({
        user_id: userId,
        task_key: TASK_DAILY_WATCH_LIKE,
        claim_date: today,
        reward_amount: reward,
      });

    if (insertErr) {
      return NextResponse.json(
        { error: 'Failed to claim daily task', message: insertErr.message },
        { status: 500 },
      );
    }

    await creditGems(userId, reward);

    return NextResponse.json({
      ok: true,
      data: {
        task_key: TASK_DAILY_WATCH_LIKE,
        reward_amount: reward,
        claimed_now: true,
        eligible_now: true,
        message: 'Reward claimed! You earned 5 gems.',
      },
    });
  }

  if (taskKey === TASK_FIRST_POST) {
    const reward = 50;
    const { data: existing } = await supabaseAdmin
      .from('user_task_reward_claims')
      .select('id')
      .eq('user_id', userId)
      .eq('task_key', TASK_FIRST_POST)
      .maybeSingle();

    if (existing) {
      return NextResponse.json({
        ok: true,
        data: {
          task_key: TASK_FIRST_POST,
          reward_amount: reward,
          claimed_now: false,
          eligible_now: false,
          message: 'This reward was already claimed.',
        },
      });
    }

    const { error: insertErr } = await supabaseAdmin
      .from('user_task_reward_claims')
      .insert({
        user_id: userId,
        task_key: TASK_FIRST_POST,
        reward_amount: reward,
        source_table: 'sparks_videos',
      });

    if (insertErr) {
      return NextResponse.json(
        { error: 'Failed to claim first post task', message: insertErr.message },
        { status: 500 },
      );
    }

    await creditGems(userId, reward);

    return NextResponse.json({
      ok: true,
      data: {
        task_key: TASK_FIRST_POST,
        reward_amount: reward,
        claimed_now: true,
        eligible_now: true,
        message: 'Reward claimed! You earned 50 gems.',
      },
    });
  }

  return NextResponse.json({ error: 'Unknown task key' }, { status: 400 });
}

async function creditGems(userId: string, gems: number) {
  try {
    await supabaseAdmin.rpc('credit_task_reward', {
      p_user_id: userId,
      p_reward: gems,
    });
    return;
  } catch {
    // Fallback to wallet update via service_role
  }

  const { data: wallet } = await supabaseAdmin
    .from('wallets')
    .select('balance')
    .eq('user_id', userId)
    .maybeSingle();

  const current = Number(wallet?.balance ?? 0);
  await supabaseAdmin
    .from('wallets')
    .update({ balance: current + gems })
    .eq('user_id', userId);
}
