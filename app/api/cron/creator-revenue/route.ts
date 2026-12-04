import { NextRequest, NextResponse } from 'next/server';

import {
  calculateCreatorRevenueGems,
  getCreatorProgramStatus,
} from '@/lib/creator-program';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function getIndiaDateString(): string {
  const istNow = new Date(Date.now() + 330 * 60 * 1000);
  return istNow.toISOString().slice(0, 10);
}

function isAuthorizedCron(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return true;
  const authHeader = request.headers.get('authorization');
  const cronHeader = request.headers.get('x-cron-secret');
  return authHeader === `Bearer ${secret}` || cronHeader === secret;
}

async function runNightlyCreatorRevenue(request: NextRequest) {
  if (!isAuthorizedCron(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const payoutDate = getIndiaDateString();
  const nowIso = new Date().toISOString();

  const { data: creators, error: creatorsError } = await supabaseAdmin
    .from('sensitive_userdata')
    .select(
      'id, creator_total_gems_earned, creator_last_paid_views',
    )
    .eq('is_creator', true);

  if (creatorsError) {
    return NextResponse.json(
      { error: creatorsError.message },
      { status: 500 },
    );
  }

  let processed = 0;
  let totalGemsAwarded = 0;

  for (const creator of creators ?? []) {
    const userId = creator.id as string;
    const status = await getCreatorProgramStatus(userId);
    const lastPaidViews = Number(creator.creator_last_paid_views ?? 0);
    const unpaidViews = Math.max(
      0,
      status.totalVerifiedUniqueViews - lastPaidViews,
    );

    const { gems, engagementRate } = calculateCreatorRevenueGems({
      unpaidViews,
      totalVerifiedUniqueViews: status.totalVerifiedUniqueViews,
      totalLikes: status.totalLikes,
      totalShares: status.totalShares,
      totalSaves: status.totalSaves,
    });

    const { error: payoutInsertError } = await supabaseAdmin
      .from('creator_revenue_payouts')
      .insert({
        user_id: userId,
        payout_date: payoutDate,
        verified_views_delta: unpaidViews,
        total_views_snapshot: status.totalVerifiedUniqueViews,
        engagement_rate: engagementRate,
        gems_awarded: gems,
      });

    // Skip if already paid out for this payout_date (unique constraint 23505)
    if (payoutInsertError) {
      continue;
    }

    if (gems > 0) {
      const { data: wallet } = await supabaseAdmin
        .from('wallets')
        .select('balance')
        .eq('user_id', userId)
        .maybeSingle();

      const currentBalance = Number(wallet?.balance ?? 0);
      if (wallet) {
        await supabaseAdmin
          .from('wallets')
          .update({ balance: currentBalance + gems })
          .eq('user_id', userId);
      } else {
        await supabaseAdmin
          .from('wallets')
          .insert({ user_id: userId, balance: gems });
      }
    }

    const previousEarned = Number(creator.creator_total_gems_earned ?? 0);
    await supabaseAdmin
      .from('sensitive_userdata')
      .update({
        creator_total_gems_earned: previousEarned + gems,
        creator_last_paid_views: status.totalVerifiedUniqueViews,
        creator_last_payout_at: nowIso,
      })
      .eq('id', userId);

    processed += 1;
    totalGemsAwarded += gems;
  }

  return NextResponse.json({
    ok: true,
    payoutDate,
    processedCreators: processed,
    totalGemsAwarded,
  });
}

export async function GET(request: NextRequest) {
  return runNightlyCreatorRevenue(request);
}

export async function POST(request: NextRequest) {
  return runNightlyCreatorRevenue(request);
}
