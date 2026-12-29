import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/supabase';
import {
  PlayApiError,
  fetchPlaySubscriptionV2,
  getGooglePlayAccessToken,
} from '@/lib/verification-plans';
import {
  PLAY_PACKAGE_NAME,
  SubscriptionRow,
  SubscriptionSyncError,
  revokeSubscriptionBenefits,
  syncSubscriptionFromPlay,
} from '@/lib/verification-subscription-sync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface PubSubPushBody {
  message?: {
    data?: string;
    messageId?: string;
    publishTime?: string;
  };
  subscription?: string;
}

interface RtdnPayload {
  version?: string;
  packageName?: string;
  eventTimeMillis?: string;
  testNotification?: { version?: string };
  subscriptionNotification?: {
    version?: string;
    notificationType?: number;
    purchaseToken?: string;
    subscriptionId?: string;
  };
  voidedPurchaseNotification?: {
    purchaseToken?: string;
    orderId?: string;
    productType?: number;
    refundType?: number;
  };
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function findUserByPurchaseToken(purchaseToken: string): Promise<string | null> {
  const { data: direct } = await supabaseAdmin
    .from('user_verification_subscriptions')
    .select('user_id')
    .eq('play_purchase_token', purchaseToken)
    .maybeSingle();
  if (direct?.user_id) return String(direct.user_id);

  const { data: linked } = await supabaseAdmin
    .from('user_verification_subscriptions')
    .select('user_id')
    .eq('linked_purchase_token', purchaseToken)
    .maybeSingle();
  if (linked?.user_id) return String(linked.user_id);

  // Brand-new purchase or upgraded chain before app called verify_purchase:
  // ask Google Play V2 for obfuscatedExternalAccountId / linkedPurchaseToken.
  const serviceAccountJson = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (!serviceAccountJson) return null;

  try {
    const accessToken = await getGooglePlayAccessToken(serviceAccountJson);
    const playData = await fetchPlaySubscriptionV2({
      accessToken,
      packageName: PLAY_PACKAGE_NAME,
      purchaseToken,
    });
    const extUid = playData.externalAccountIdentifiers?.obfuscatedExternalAccountId?.trim();
    if (extUid) return extUid;

    if (playData.linkedPurchaseToken) {
      const { data: oldRow } = await supabaseAdmin
        .from('user_verification_subscriptions')
        .select('user_id')
        .eq('play_purchase_token', playData.linkedPurchaseToken)
        .maybeSingle();
      if (oldRow?.user_id) return String(oldRow.user_id);
    }
  } catch {
    return null;
  }

  return null;
}

export async function POST(request: NextRequest) {
  const configuredSecret = process.env.GOOGLE_PLAY_RTDN_SECRET?.trim() || '';
  if (!configuredSecret) {
    return NextResponse.json(
      { error: 'GOOGLE_PLAY_RTDN_SECRET is not configured' },
      { status: 503 },
    );
  }

  const providedToken =
    request.nextUrl.searchParams.get('token')?.trim() ||
    request.headers.get('x-rtdn-secret')?.trim() ||
    '';
  if (!providedToken || !safeEqual(providedToken, configuredSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let body: PubSubPushBody;
  try {
    body = (await request.json()) as PubSubPushBody;
  } catch {
    return NextResponse.json({ status: 'ignored', reason: 'invalid_json' }, { status: 200 });
  }

  const messageId = body.message?.messageId?.trim() || '';
  const dataB64 = body.message?.data?.trim() || '';
  if (!dataB64) {
    return NextResponse.json({ status: 'ignored', reason: 'empty_data' }, { status: 200 });
  }

  let payload: RtdnPayload;
  try {
    const decoded = Buffer.from(dataB64, 'base64').toString('utf8');
    payload = JSON.parse(decoded) as RtdnPayload;
  } catch {
    return NextResponse.json({ status: 'ignored', reason: 'bad_payload' }, { status: 200 });
  }

  if (payload.packageName && payload.packageName !== PLAY_PACKAGE_NAME) {
    return NextResponse.json({ status: 'ignored', reason: 'wrong_package' }, { status: 200 });
  }

  const eventTimeIso = payload.eventTimeMillis
    ? new Date(Number(payload.eventTimeMillis)).toISOString()
    : body.message?.publishTime || new Date().toISOString();

  const notif = payload.subscriptionNotification;
  const voided = payload.voidedPurchaseNotification;
  const eventType = payload.testNotification
    ? 'test'
    : notif
      ? 'subscription'
      : voided
        ? 'voided'
        : 'unknown';
  const purchaseToken =
    notif?.purchaseToken?.trim() || voided?.purchaseToken?.trim() || null;

  // Idempotency log — skip duplicate Pub/Sub deliveries cleanly
  if (messageId) {
    const { error: logErr } = await supabaseAdmin
      .from('subscription_events')
      .insert({
        message_id: messageId,
        purchase_token: purchaseToken,
        notification_type: notif?.notificationType ?? null,
        event_type: eventType,
        payload,
      });
    if (logErr) {
      if (logErr.code === '23505') {
        return NextResponse.json({ status: 'ok', duplicate: true }, { status: 200 });
      }
      // If table missing (42P01), still process the notification instead of dropping it!
      if (logErr.code !== '42P01') {
        console.error('[RTDN] event log error:', logErr.message);
      }
    }
  }

  if (eventType === 'test' || !purchaseToken) {
    return NextResponse.json({ status: 'ok', eventType }, { status: 200 });
  }

  try {
    const userId = await findUserByPurchaseToken(purchaseToken);
    if (!userId) {
      return NextResponse.json({ status: 'ok', skipped: 'user_not_found' }, { status: 200 });
    }

    if (messageId) {
      await supabaseAdmin
        .from('subscription_events')
        .update({ user_id: userId })
        .eq('message_id', messageId);
    }

    // Refund / chargeback -> revoke immediately
    if (eventType === 'voided') {
      const { data: existingSub } = await supabaseAdmin
        .from('user_verification_subscriptions')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();

      if (existingSub) {
        await revokeSubscriptionBenefits(
          userId,
          existingSub as SubscriptionRow,
          'expired',
          {
            last_rtdn_at: eventTimeIso,
            last_play_sync_at: new Date().toISOString(),
          },
        );
      }
      return NextResponse.json({ status: 'ok', revoked: true }, { status: 200 });
    }

    // Subscription state notification (renewed, recovered, canceled, on_hold, paused, revoked, expired, etc.)
    const result = await syncSubscriptionFromPlay({
      userId,
      purchaseToken,
      requireActive: false,
      rtdnTimestampIso: eventTimeIso,
    });

    return NextResponse.json({ status: 'ok', result }, { status: 200 });
  } catch (err) {
    // Non-retryable permanent Play/business errors -> ack 200 so Pub/Sub doesn't loop forever.
    if (err instanceof SubscriptionSyncError && err.status >= 400 && err.status < 500) {
      return NextResponse.json(
        { status: 'ignored', code: err.code, message: err.message },
        { status: 200 },
      );
    }
    if (err instanceof PlayApiError && (err.status === 400 || err.status === 404 || err.status === 410)) {
      return NextResponse.json(
        { status: 'ignored', statusCode: err.status, message: err.message },
        { status: 200 },
      );
    }
    // Transient DB / Google API outage -> return 500 so Pub/Sub retries with backoff.
    console.error('[RTDN] transient failure:', err);
    return NextResponse.json(
      { error: 'Transient error' },
      { status: 500 },
    );
  }
}
