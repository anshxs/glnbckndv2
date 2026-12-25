import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function getOwnedDesignerId(userId: string): Promise<string | null> {
  const { data } = await supabaseAdmin
    .from('designers')
    .select('id')
    .eq('user_id', userId)
    .maybeSingle();
  return data?.id ? String(data.id) : null;
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const designerId = searchParams.get('designerId')?.trim();
  if (!designerId) {
    return NextResponse.json(
      { error: 'designerId is required' },
      { status: 400 },
    );
  }

  const { data, error } = await supabaseAdmin
    .from('designer_products')
    .select('*')
    .eq('designer_id', designerId)
    .eq('is_active', true)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: false });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load designer products', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? [] });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const designerId = await getOwnedDesignerId(auth.user.id);
  if (!designerId) {
    return NextResponse.json(
      { error: 'Only linked GFX artists can list products.' },
      { status: 403 },
    );
  }

  const body = await readJsonBody<{
    title?: string;
    category?: string;
    description?: string;
    priceInr?: number;
    price_inr?: number;
    turnaroundHours?: number;
    turnaround_hours?: number;
    images?: string[];
  }>(request);

  const title = (body.title ?? '').trim();
  if (!title) {
    return NextResponse.json(
      { error: 'Product title is required.' },
      { status: 400 },
    );
  }

  const rawPrice = body.priceInr ?? body.price_inr ?? 0;
  const priceInr = Number.isFinite(Number(rawPrice))
    ? Math.max(0, Math.trunc(Number(rawPrice)))
    : 0;

  const rawTurnaround = body.turnaroundHours ?? body.turnaround_hours ?? 24;
  const turnaroundHours = Number.isFinite(Number(rawTurnaround))
    ? Math.max(1, Math.trunc(Number(rawTurnaround)))
    : 24;

  const images = Array.isArray(body.images)
    ? body.images
        .map((u) => String(u ?? '').trim())
        .filter(Boolean)
        .slice(0, 12)
    : [];

  const { data, error } = await supabaseAdmin
    .from('designer_products')
    .insert({
      designer_id: designerId,
      title,
      category: (body.category ?? 'Tournament Poster').trim() || 'Tournament Poster',
      description: body.description?.trim() || null,
      price_inr: priceInr,
      turnaround_hours: turnaroundHours,
      images,
      is_active: true,
    })
    .select()
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to create product', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data });
}

export async function PATCH(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const designerId = await getOwnedDesignerId(auth.user.id);
  if (!designerId) {
    return NextResponse.json(
      { error: 'Only linked GFX artists can edit products.' },
      { status: 403 },
    );
  }

  const body = await readJsonBody<{
    productId?: string;
    title?: string;
    category?: string;
    description?: string;
    priceInr?: number;
    turnaroundHours?: number;
    images?: string[];
  }>(request);

  const productId = body.productId?.trim();
  if (!productId) {
    return NextResponse.json(
      { error: 'productId is required.' },
      { status: 400 },
    );
  }

  const updates: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };
  if (typeof body.title === 'string' && body.title.trim()) {
    updates.title = body.title.trim();
  }
  if (typeof body.category === 'string' && body.category.trim()) {
    updates.category = body.category.trim();
  }
  if (body.description !== undefined) {
    updates.description = body.description.trim() || null;
  }
  if (body.priceInr !== undefined && Number.isFinite(Number(body.priceInr))) {
    updates.price_inr = Math.max(0, Math.trunc(Number(body.priceInr)));
  }
  if (
    body.turnaroundHours !== undefined &&
    Number.isFinite(Number(body.turnaroundHours))
  ) {
    updates.turnaround_hours = Math.max(1, Math.trunc(Number(body.turnaroundHours)));
  }
  if (Array.isArray(body.images)) {
    updates.images = body.images
      .map((u) => String(u ?? '').trim())
      .filter(Boolean)
      .slice(0, 12);
  }

  const { data, error } = await supabaseAdmin
    .from('designer_products')
    .update(updates)
    .eq('id', productId)
    .eq('designer_id', designerId)
    .select()
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to update product', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}

export async function DELETE(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const designerId = await getOwnedDesignerId(auth.user.id);
  if (!designerId) {
    return NextResponse.json(
      { error: 'Only linked GFX artists can delete products.' },
      { status: 403 },
    );
  }

  const { searchParams } = new URL(request.url);
  const productId = searchParams.get('productId')?.trim();
  if (!productId) {
    return NextResponse.json(
      { error: 'productId is required.' },
      { status: 400 },
    );
  }

  const { error } = await supabaseAdmin
    .from('designer_products')
    .delete()
    .eq('id', productId)
    .eq('designer_id', designerId);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to delete product', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
