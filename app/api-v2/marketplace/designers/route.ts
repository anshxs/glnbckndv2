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
    .from('designers')
    .select('*')
    .eq('is_active', true)
    .order('is_verified', { ascending: false })
    .order('created_at', { ascending: false });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load designers', message: error.message },
      { status: 500 },
    );
  }

  const designers = (data ?? []) as Array<Record<string, unknown>>;
  const designerIds = designers
    .map((d) => String(d.id ?? '').trim())
    .filter(Boolean);

  const productsByDesigner = new Map<string, Array<Record<string, unknown>>>();
  if (designerIds.length > 0) {
    try {
      const { data: productRows, error: prodErr } = await supabaseAdmin
        .from('designer_products')
        .select('*')
        .in('designer_id', designerIds)
        .eq('is_active', true)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: false });

      if (!prodErr && productRows) {
        for (const row of productRows as Array<Record<string, unknown>>) {
          const did = String(row.designer_id ?? '');
          if (!did) continue;
          const list = productsByDesigner.get(did) ?? [];
          list.push(row);
          productsByDesigner.set(did, list);
        }
      }
    } catch {
      // Table may not be migrated yet; keep legacy response intact.
    }
  }

  const enriched = designers.map((d) => ({
    ...d,
    products: productsByDesigner.get(String(d.id ?? '')) ?? [],
  }));

  return NextResponse.json({ ok: true, data: enriched });
}
