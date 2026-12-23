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

    const [{ data, error }, { data: userRow }] = await Promise.all([
      supabaseAdmin.rpc('get_referral_status_for_user', {
        p_user_id: auth.user.id,
      }),
      supabaseAdmin
        .from('sensitive_userdata')
        .select('is_greentick')
        .eq('id', auth.user.id)
        .maybeSingle(),
    ]);

    if (error) {
      return NextResponse.json(
        { error: 'Referral status failed', message: error.message },
        { status: 400 },
      );
    }

    const enriched =
      data && typeof data === 'object'
        ? {
            ...(data as Record<string, unknown>),
            is_greentick: Boolean(userRow?.is_greentick),
          }
        : data;

    if (
      enriched &&
      typeof enriched === 'object' &&
      'referrals' in enriched &&
      Array.isArray((enriched as { referrals?: unknown[] }).referrals)
    ) {
      (enriched as { referrals: unknown[] }).referrals = (
        enriched as { referrals: unknown[] }
      ).referrals.slice(0, 20);
    }

    return NextResponse.json({
      apiVersion: 'v2',
      authenticated: true,
      data: enriched,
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
