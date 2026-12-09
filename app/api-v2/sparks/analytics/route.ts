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

  const userId = auth.user.id;
  const body = await readJsonBody<{
    action?: string;
    videoId?: string;
    watchedMs?: number;
    rewatchedMs?: number;
    completed?: boolean;
    tags?: string[];
    delta?: number;
    events?: unknown[];
  }>(request);

  if (body.action === 'record_view' && body.videoId) {
    const { error } = await supabaseAdmin.rpc('record_sparks_view', {
      p_video_id: body.videoId,
      p_user_id: userId,
      p_watched_ms: body.watchedMs ?? 0,
      p_rewatched_ms: body.rewatchedMs ?? 0,
      p_completed: body.completed === true,
      p_source: 'feed',
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to record view', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'update_interests' && Array.isArray(body.tags)) {
    const delta = typeof body.delta === 'number' ? body.delta : 0.01;
    await Promise.allSettled(
      body.tags.map((tag) =>
        supabaseAdmin.rpc('update_sparks_user_interest', {
          p_user_id: userId,
          p_interest: tag,
          p_delta: delta,
        }),
      ),
    );
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'batch_events' && Array.isArray(body.events)) {
    const { error } = await supabaseAdmin.rpc('batch_insert_feed_events', {
      p_events: JSON.stringify(body.events),
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to flush feed events', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}
