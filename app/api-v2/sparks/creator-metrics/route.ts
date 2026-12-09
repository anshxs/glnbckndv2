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
  const creatorId = searchParams.get('creatorId')?.trim() || auth.user.id;

  try {
    const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
      'get_sparks_creator_metrics',
      { p_creator_id: creatorId },
    );
    if (!rpcErr && rpcData && typeof rpcData === 'object') {
      return NextResponse.json({ ok: true, data: rpcData });
    }
  } catch {
    // Fallback to table
  }

  const { data: row } = await supabaseAdmin
    .from('sparks_creator_metrics')
    .select('*')
    .eq('creator_id', creatorId)
    .maybeSingle();

  return NextResponse.json({
    ok: true,
    data: row ?? {
      creator_id: creatorId,
      total_videos: 0,
      total_views: 0,
      total_likes: 0,
      total_comments: 0,
      total_shares: 0,
      total_saves: 0,
    },
  });
}
