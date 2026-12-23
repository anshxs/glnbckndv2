import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const AFFILIATE_REFERRAL_THRESHOLD = 100;

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiV2Auth(request);
    if (auth.response) return auth.response;

    const maintenanceResponse = await blockApiV2IfMaintenance();
    if (maintenanceResponse) return maintenanceResponse;

    const [{ data: statusData, error: statusError }, { data: userRow }] =
      await Promise.all([
        supabaseAdmin.rpc('get_referral_status_for_user', {
          p_user_id: auth.user.id,
        }),
        supabaseAdmin
          .from('sensitive_userdata')
          .select('is_greentick')
          .eq('id', auth.user.id)
          .maybeSingle(),
      ]);

    if (statusError) {
      return NextResponse.json(
        { error: 'Referral check failed', message: statusError.message },
        { status: 400 },
      );
    }

    const totalReferrals =
      statusData && typeof statusData === 'object'
        ? Number((statusData as { total_referrals?: number }).total_referrals ?? 0)
        : 0;

    if (userRow?.is_greentick === true) {
      return NextResponse.json({
        apiVersion: 'v2',
        authenticated: true,
        alreadyApplied: true,
        data: {
          ...(typeof statusData === 'object' && statusData ? statusData : {}),
          is_greentick: true,
        },
        userId: auth.user.id,
      });
    }

    if (totalReferrals < AFFILIATE_REFERRAL_THRESHOLD) {
      const remaining = Math.max(0, AFFILIATE_REFERRAL_THRESHOLD - totalReferrals);
      return NextResponse.json(
        {
          error: 'Not eligible',
          message: `Requires at least ${AFFILIATE_REFERRAL_THRESHOLD} referrals to unlock the Affiliate green tick (${remaining} remaining).`,
        },
        { status: 403 },
      );
    }

    const { error: updateError } = await supabaseAdmin
      .from('sensitive_userdata')
      .update({ is_greentick: true })
      .eq('id', auth.user.id);

    if (updateError) {
      return NextResponse.json(
        {
          error: 'Badge activation failed',
          message: updateError.message,
        },
        { status: 400 },
      );
    }

    return NextResponse.json({
      apiVersion: 'v2',
      authenticated: true,
      data: {
        ...(typeof statusData === 'object' && statusData ? statusData : {}),
        is_greentick: true,
      },
      userId: auth.user.id,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Affiliate Program apply failed',
        message:
          error instanceof Error
            ? error.message
            : 'Unable to apply for the Affiliate Program.',
      },
      { status: 400 },
    );
  }
}
