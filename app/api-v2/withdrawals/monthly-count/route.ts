import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const now = new Date();
  const startOfMonth = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
  ).toISOString();

  const { count, error } = await supabaseAdmin
    .from('transactions')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', auth.user.id)
    .eq('transaction_type', 'WITHDRAWAL')
    .gte('created_at', startOfMonth)
    .not('payment_status', 'in', '("failed","cancelled","rejected")');

  if (error) {
    console.error('[api-v2/withdrawals/monthly-count] GET failed:', error);
    return NextResponse.json(
      { error: 'Failed to load withdrawal count', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, count: count ?? 0 });
}
