import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { readJsonBody } from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type ClaimReferralBody = {
  referral_code?: unknown;
  device_id?: unknown;
  deviceId?: unknown;
  referral_id?: unknown;
  referral_ids?: unknown;
};

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiV2Auth(request);
    if (auth.response) return auth.response;

    const parsedData = await readJsonBody<ClaimReferralBody>(request);
    const parsed = { data: parsedData };
const maintenanceResponse = await blockApiV2IfMaintenance();
    if (maintenanceResponse) return maintenanceResponse;

    const referralCode =
      (parsed.data.referral_code ?? parsed.data.referral_id ?? '')
        .toString()
        .trim()
        .toUpperCase();
    const deviceId =
      (parsed.data.device_id ?? parsed.data.deviceId ?? '')
        .toString()
        .trim() || null;

    if (!/^[A-Za-z0-9]{6}$/.test(referralCode)) {
      return NextResponse.json(
        {
          error: 'Invalid referral code',
          message: 'Enter a valid 6 character referral code.',
        },
        { status: 400 },
      );
    }

    const { data, error } = await supabaseAdmin.rpc(
      'claim_referral_reward_for_user',
      {
        p_referred_user_id: auth.user.id,
        p_referral_code: referralCode,
        p_device_id: deviceId,
      },
    );

    if (error || !data) {
      return NextResponse.json(
        {
          error: 'Referral failed',
          message: error?.message ?? 'Unable to apply referral code.',
        },
        { status: 400 },
      );
    }

    if (data.fraud_detected === true) {
      return NextResponse.json({
        apiVersion: 'v2',
        authenticated: true,
        data,
        userId: auth.user.id,
      });
    }

    if (data.success !== true) {
      return NextResponse.json(
        {
          error: 'Referral failed',
          message: data.message ?? 'Unable to apply referral code.',
          data,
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
        error: 'Referral failed',
        message:
          error instanceof Error
            ? error.message
            : 'Unable to apply referral code.',
      },
      { status: 400 },
    );
  }
}
