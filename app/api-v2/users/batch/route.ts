import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{ userIds?: string[] }>(request);
  const userIds = Array.from(
    new Set(
      (Array.isArray(body.userIds) ? body.userIds : [])
        .map((id) => String(id).trim())
        .filter(Boolean),
    ),
  ).slice(0, 100);

  if (userIds.length === 0) {
    return NextResponse.json({ ok: true, data: {} });
  }

  const { data, error } = await supabaseAdmin
    .from('sensitive_userdata')
    .select(
      'id, name, username, avatarurl, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
    )
    .in('id', userIds);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load users', message: error.message },
      { status: 500 },
    );
  }

  const map: Record<string, unknown> = {};
  for (const row of data ?? []) {
    if (row.id) map[String(row.id)] = row;
  }

  return NextResponse.json({ ok: true, data: map });
}
