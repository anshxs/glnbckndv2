import { NextRequest, NextResponse } from 'next/server';

import { guardApiV2Request } from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const auth = await guardApiV2Request(request);
  if (auth.response) return auth.response;

  const { data, error } = await supabaseAdmin
    .from('wallets')
    .select('*')
    .eq('user_id', auth.user.id)
    .maybeSingle();

  if (error) {
    console.error('[api-v2/wallet] GET failed:', error);
    return NextResponse.json(
      { error: 'Failed to load wallet', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}
