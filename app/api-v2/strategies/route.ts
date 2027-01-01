import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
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
  const id = searchParams.get('id')?.trim();
  const mapId = searchParams.get('mapId')?.trim();
  const assetPath = searchParams.get('assetPath')?.trim();

  if (assetPath) {
    const { data, error } = await supabaseAdmin
      .from('user_map_strategies')
      .select('id, title')
      .eq('user_id', auth.user.id)
      .eq('asset_path', assetPath)
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load recent strategy', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? null });
  }

  if (id) {
    const { data, error } = await supabaseAdmin
      .from('user_map_strategies')
      .select(
        'id, title, operations, redo_operations, canvas_scale, canvas_rotation, canvas_offset_x, canvas_offset_y, show_coins',
      )
      .eq('user_id', auth.user.id)
      .eq('id', id)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load strategy', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? null });
  }

  if (mapId) {
    const { data, error } = await supabaseAdmin
      .from('user_map_strategies')
      .select('id, title, updated_at')
      .eq('user_id', auth.user.id)
      .eq('map_id', mapId)
      .order('updated_at', { ascending: false });

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load map strategies', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  let { data, error } = await supabaseAdmin
    .from('user_map_strategies')
    .select(
      'id, map_id, map_name, place_id, asset_path, title, game_id, game_slug, game_name, updated_at',
    )
    .eq('user_id', auth.user.id)
    .order('updated_at', { ascending: false });

  if (error?.code === '42703') {
    const fallback = await supabaseAdmin
      .from('user_map_strategies')
      .select('id, map_id, map_name, place_id, asset_path, title, updated_at')
      .eq('user_id', auth.user.id)
      .order('updated_at', { ascending: false });
    data = (fallback.data ?? []).map((row) => ({
      ...row,
      game_id: null,
      game_slug: null,
      game_name: null,
    }));
    error = fallback.error;
  }

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load strategies', message: error.message },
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

  const body = await readJsonBody<Record<string, unknown>>(request);
  const payload = {
    ...body,
    user_id: auth.user.id,
  };

  const { data, error } = await supabaseAdmin
    .from('user_map_strategies')
    .insert(payload)
    .select('id')
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to create strategy', message: error.message },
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

  const body = await readJsonBody<Record<string, unknown>>(request);
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id) {
    return NextResponse.json({ error: 'id is required' }, { status: 400 });
  }

  const updatePayload: Record<string, unknown> = { ...body };
  delete updatePayload.id;
  updatePayload.user_id = auth.user.id;

  const { data, error } = await supabaseAdmin
    .from('user_map_strategies')
    .update(updatePayload)
    .eq('id', id)
    .eq('user_id', auth.user.id)
    .select('id')
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to update strategy', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data });
}

export async function DELETE(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id')?.trim();
  if (!id) {
    return NextResponse.json({ error: 'id is required' }, { status: 400 });
  }

  const { error } = await supabaseAdmin
    .from('user_map_strategies')
    .delete()
    .eq('id', id)
    .eq('user_id', auth.user.id);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to delete strategy', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
