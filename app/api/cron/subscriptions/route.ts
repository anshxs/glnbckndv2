import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/supabase';
import {
  SubscriptionRow,
  reconcileUserSubscription,
} from '@/lib/verification-subscription-sync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET?.trim() || '';
  if (!cronSecret) {
    return NextResponse.json(
      { error: 'CRON_SECRET is not configured' },
      { status: 503 },
    );
  }

  const authHeader = request.headers.get('authorization')?.trim() || '';
  const bearer = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : '';
  if (!bearer || !safeEqual(bearer, cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const now = Date.now();
  const oneHourFromNowIso = new Date(now + 60 * 60 * 1000).toISOString();
  const oneDayAgoIso = new Date(now - 24 * 60 * 60 * 1000).toISOString();

  // 1. Active/grace/canceled subscriptions near/past expiry OR stale sync
  const { data: dueRows, error: dueErr } = await supabaseAdmin
    .from('user_verification_subscriptions')
    .select('*')
    .in('status', ['active', 'grace', 'canceled'])
    .or(
      `expires_at.lte.${oneHourFromNowIso},last_play_sync_at.is.null,last_play_sync_at.lte.${oneDayAgoIso}`,
    )
    .order('expires_at', { ascending: true })
    .limit(100);

  if (dueErr) {
    return NextResponse.json(
      { error: dueErr.message },
      { status: 500 },
    );
  }

  // 2. Also check up to 25 held/paused subscriptions so missed recoveries auto-reactivate
  const { data: holdRows } = await supabaseAdmin
    .from('user_verification_subscriptions')
    .select('*')
    .in('status', ['on_hold', 'paused'])
    .or(`last_play_sync_at.is.null,last_play_sync_at.lte.${oneDayAgoIso}`)
    .order('updated_at', { ascending: true })
    .limit(25);

  const candidates = [
    ...((dueRows ?? []) as SubscriptionRow[]),
    ...((holdRows ?? []) as SubscriptionRow[]),
  ];

  let renewed = 0;
  let revoked = 0;
  let unchanged = 0;
  let errors = 0;

  const batchSize = 5;
  for (let i = 0; i < candidates.length; i += batchSize) {
    const batch = candidates.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (sub) => {
        try {
          const res = await reconcileUserSubscription(sub.user_id, sub, {
            forcePlayCheck: true,
          });
          if (res.action === 'renewed') renewed++;
          else if (res.action === 'revoked') revoked++;
          else unchanged++;
        } catch (err) {
          errors++;
          console.error('[Cron/subscriptions] failed for user', sub.user_id, err);
        }
      }),
    );
  }

  return NextResponse.json({
    ok: true,
    checked: candidates.length,
    renewed,
    revoked,
    unchanged,
    errors,
  });
}
