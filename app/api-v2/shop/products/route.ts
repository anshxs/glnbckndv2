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

  const { data, error } = await supabaseAdmin
    .from('products')
    .select(
      'id, name, description, category, images, mrp, selling_price, stock, is_active, requires_customization, customization_label, splash_color',
    )
    .eq('is_active', true)
    .order('category')
    .order('created_at', { ascending: false });

  if (error) {
    console.error('[api-v2/shop/products] GET failed:', error);
    return NextResponse.json(
      { error: 'Failed to load products', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? [] });
}
