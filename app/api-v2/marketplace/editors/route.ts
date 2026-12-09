import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import {
  createUserSupabaseClient,
  extractBearerToken,
  supabaseAdmin,
} from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id')?.trim();
  const orders = searchParams.get('orders') === 'true';

  if (orders) {
    const rawLimit = Number(searchParams.get('limit') ?? '50');
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100)
      : 50;

    const { data, error } = await supabaseAdmin
      .from('editor_orders')
      .select(
        '*, editors(id, editor_name, avatar_url, is_verified), editor_order_ratings(id, rating, review, created_at)',
      )
      .eq('user_id', auth.user.id)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load editor orders', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  if (id) {
    const { data, error } = await supabaseAdmin
      .from('editors')
      .select('*')
      .eq('id', id)
      .eq('is_active', true)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load editor', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, data: data ?? null });
  }

  const { data, error } = await supabaseAdmin
    .from('editors')
    .select('*')
    .eq('is_active', true)
    .order('is_verified', { ascending: false })
    .order('created_at', { ascending: false });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load editors', message: error.message },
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

  const token = extractBearerToken(request);
  if (!token) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const userClient = createUserSupabaseClient(token);

  const body = await readJsonBody<{
    action?: string;
    editorId?: string;
    clipLinks?: string[];
    brief?: string;
    orderId?: string;
    rating?: number;
    review?: string | null;
  }>(request);

  if (body.action === 'create_order') {
    const { data, error } = await userClient.rpc('create_editor_order', {
      p_editor_id: body.editorId,
      p_clip_links: body.clipLinks ?? [],
      p_brief: body.brief ?? '',
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to create order', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? {} });
  }

  if (body.action === 'submit_rating') {
    const { data, error } = await userClient.rpc(
      'submit_editor_order_rating',
      {
        p_order_id: body.orderId,
        p_rating: body.rating,
        p_review: body.review ?? null,
      },
    );
    if (error) {
      return NextResponse.json(
        { error: 'Failed to submit rating', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? {} });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}
