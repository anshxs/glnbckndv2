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
  const groupId = searchParams.get('groupId')?.trim();

  if (groupId) {
    const { data: group, error: groupErr } = await supabaseAdmin
      .from('tournament_groups')
      .select('host_id')
      .eq('id', groupId)
      .maybeSingle();

    if (groupErr) {
      return NextResponse.json(
        { error: 'Failed to load group host', message: groupErr.message },
        { status: 500 },
      );
    }

    const hostId = group?.host_id?.toString();
    if (!hostId) {
      return NextResponse.json({ ok: true, host: null });
    }

    const { data: host, error: hostErr } = await supabaseAdmin
      .from('tournament_hosts')
      .select('id, user_id, name, phone, is_active, notes, created_at')
      .eq('id', hostId)
      .maybeSingle();

    if (hostErr) {
      return NextResponse.json(
        { error: 'Failed to load host', message: hostErr.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, host: host ?? null });
  }

  const { data: host, error } = await supabaseAdmin
    .from('tournament_hosts')
    .select('id, user_id, name, phone, is_active, notes, created_at')
    .eq('user_id', auth.user.id)
    .eq('is_active', true)
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to check host status', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, isHost: host != null, host: host ?? null });
}
