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
      'get_earn_task_statuses_for_user',
      { p_user_id: auth.user.id },
    );

    if (error) {
      return NextResponse.json(
        { error: 'Status failed', message: error.message },
        { status: 400 },
      );
    }

    const statuses = Array.isArray(data) ? [...data] : [];

    if (!statuses.some((s: any) => s.task_key === 'rate_glenn_playstore')) {
      const { data: rateClaim } = await supabaseAdmin
        .from('user_task_reward_claims')
        .select('id')
        .eq('user_id', auth.user.id)
        .eq('task_key', 'rate_glenn_playstore')
        .maybeSingle();

      statuses.push({
        task_key: 'rate_glenn_playstore',
        claimed: !!rateClaim,
        eligible: true,
      });
    }

    return NextResponse.json({
      apiVersion: 'v2',
      authenticated: true,
      data: statuses,
      userId: auth.user.id,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Status failed',
        message:
          error instanceof Error ? error.message : 'Unable to load tasks.',
      },
      { status: 400 },
    );
  }
}
