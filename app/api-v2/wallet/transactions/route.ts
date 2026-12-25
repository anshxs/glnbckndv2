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

  const { searchParams } = new URL(request.url);
  const rawLimit = Number(searchParams.get('limit') ?? '50');
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100)
    : 50;
  const rawOffset = Number(searchParams.get('offset') ?? '0');
  const offset = Number.isFinite(rawOffset)
    ? Math.max(Math.trunc(rawOffset), 0)
    : 0;
  const before = searchParams.get('before')?.trim();
  const transactionType = searchParams.get('transactionType')?.trim();

  let query = supabaseAdmin
    .from('transactions')
    .select('*')
    .eq('user_id', auth.user.id);

  if (transactionType) {
    query = query.eq('transaction_type', transactionType);
  }

  if (before) {
    query = query.lt('created_at', before);
  }

  const ordered = query.order('created_at', { ascending: false });
  const { data, error } = before
    ? await ordered.limit(limit)
    : await ordered.range(offset, offset + limit - 1);

  if (error) {
    console.error('[api-v2/wallet/transactions] GET failed:', error);
    return NextResponse.json(
      { error: 'Failed to load transactions', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    data: data ?? [],
    hasMore: (data?.length ?? 0) >= limit,
  });
}
