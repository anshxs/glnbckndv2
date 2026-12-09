import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ORG_COLUMNS =
  'id, name, slug, description, logo_url, banner_url, contact, support_contact, discord_url, instagram_url, youtube_url, website_url, is_verified, owner_id, created_at';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('mode')?.trim();
  const ownerId = searchParams.get('ownerId')?.trim();
  const orgId = searchParams.get('id')?.trim();
  const limitRaw = Number.parseInt(searchParams.get('limit') ?? '30', 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 30;

  if (orgId) {
    const { data, error } = await supabaseAdmin
      .from('organizations')
      .select(ORG_COLUMNS)
      .eq('id', orgId)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load organization', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? null });
  }

  if (ownerId) {
    const targetOwner = ownerId === 'me' ? auth.user.id : ownerId;
    const { data, error } = await supabaseAdmin
      .from('organizations')
      .select(ORG_COLUMNS)
      .eq('owner_id', targetOwner)
      .order('created_at', { ascending: false });

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load organizations', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  // Explore / top organizations listing
  let query = supabaseAdmin
    .from('organizations')
    .select(ORG_COLUMNS)
    .order('is_verified', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(limit);

  if (mode === 'verified') {
    query = supabaseAdmin
      .from('organizations')
      .select(ORG_COLUMNS)
      .eq('is_verified', true)
      .order('created_at', { ascending: false })
      .limit(limit);
  }

  const { data, error } = await query;
  if (error) {
    return NextResponse.json(
      { error: 'Failed to load organizations', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? [] });
}
