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
  const r2Key = searchParams.get('r2Key')?.trim();
  const videoRecordUrl = searchParams.get('videoRecordUrl')?.trim();

  if (!r2Key && !videoRecordUrl) {
    return NextResponse.json(
      { error: 'r2Key or videoRecordUrl is required' },
      { status: 400 },
    );
  }

  let query = supabaseAdmin
    .from('sparks_videos')
    .select('id')
    .eq('creator_id', auth.user.id);

  if (r2Key) {
    const safeKey = r2Key.replace(/[,%()]/g, '');
    query = query.or(`video_url.ilike.%${safeKey}%`);
  } else if (videoRecordUrl) {
    query = query.eq('video_url', videoRecordUrl);
  }

  const { data, error } = await query.maybeSingle();
  if (error) {
    return NextResponse.json(
      { error: 'Failed to check spark status', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}
