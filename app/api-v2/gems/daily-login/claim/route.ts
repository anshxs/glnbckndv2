import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiV2Auth(request);
    if (auth.response) {
      return auth.response;
    }

    const parsedData = await readJsonBody<Record<string, unknown>>(request);
    if (Object.keys(parsedData).length > 0) {
      return NextResponse.json(
        { error: 'Invalid request', message: 'This endpoint accepts no fields.' },
        { status: 400 },
      );
    }

    const maintenanceResponse = await blockApiV2IfMaintenance();
    if (maintenanceResponse) {
      return maintenanceResponse;
    }

    const { data, error } = await supabaseAdmin.rpc(
      'claim_daily_gem_checkin_for_user',
      { p_user_id: auth.user.id },
    );

    if (error || !data) {
      return NextResponse.json(
        {
          error: 'Claim failed',
          message: error?.message ?? 'Unable to claim daily login reward.',
        },
        { status: 400 },
      );
    }

    return NextResponse.json({
      apiVersion: 'v2',
      authenticated: true,
      data,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Claim failed',
        message:
          error instanceof Error
            ? error.message
            : 'Unable to claim daily login reward.',
      },
      { status: 400 },
    );
  }
}
