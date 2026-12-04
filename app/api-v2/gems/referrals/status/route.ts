import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiV2Auth(request);
    if (auth.response) return auth.response;

    const maintenanceResponse = await blockApiV2IfMaintenance();
    if (maintenanceResponse) return maintenanceResponse;

    const { data, error } = await supabaseAdmin.rpc(
      'get_referral_status_for_user',
      { p_user_id: auth.user.id },
    );

    if (error) {
      return NextResponse.json(
        { error: 'Referral status failed', message: error.message },
        { status: 400 },
      );
    }

    if (
      data &&
      typeof data === 'object' &&
      'referrals' in data &&
      Array.isArray((data as { referrals?: unknown[] }).referrals)
    ) {
      (data as { referrals: unknown[] }).referrals = (
        data as { referrals: unknown[] }
      ).referrals.slice(0, 20);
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
        error: 'Referral status failed',
        message:
          error instanceof Error
            ? error.message
            : 'Unable to load referral status.',
      },
      { status: 400 },
    );
  }
}
