import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { resolveVideoPlaybackUrl } from '@/lib/r2-utils';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { data: saveRows, error: saveErr } = await supabaseAdmin
    .from('sparks_video_saves')
    .select('video_id, created_at')
    .eq('user_id', auth.user.id)
    .order('created_at', { ascending: false })
    .limit(60);

  if (saveErr) {
    return NextResponse.json(
      { error: 'Failed to load saved sparks', message: saveErr.message },
      { status: 500 },
    );
  }

  const videoIds = (saveRows ?? [])
    .map((r) => r.video_id?.toString())
    .filter((id): id is string => Boolean(id));

  if (videoIds.length === 0) {
    return NextResponse.json({ ok: true, data: [] });
  }

  const { data: videos, error: vidErr } = await supabaseAdmin
    .from('sparks_videos')
    .select('*')
    .in('id', videoIds);

  if (vidErr) {
    return NextResponse.json(
      { error: 'Failed to load saved spark details', message: vidErr.message },
      { status: 500 },
    );
  }

  const creatorIds = Array.from(
    new Set(
      (videos ?? [])
        .map((v) => v.creator_id?.toString())
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const creatorsById: Record<string, unknown> = {};
  if (creatorIds.length > 0) {
    const { data: creators } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id, name, username, avatarurl, is_bluetick, is_redtick')
      .in('id', creatorIds);
    for (const c of creators ?? []) {
      if (c.id) creatorsById[String(c.id)] = c;
    }
  }

  const videosById: Record<string, Record<string, unknown>> = {};
  await Promise.all(
    (videos ?? []).map(async (v) => {
      if (!v.id) return;
      const cid = v.creator_id?.toString();
      const resolvedUrl = v.video_url
        ? await resolveVideoPlaybackUrl(String(v.video_url))
        : '';
      videosById[String(v.id)] = {
        ...v,
        video_url: resolvedUrl,
        creator: cid ? (creatorsById[cid] ?? null) : null,
      };
    }),
  );

  const ordered = videoIds
    .map((id) => videosById[id])
    .filter((v): v is Record<string, unknown> => Boolean(v));

  return NextResponse.json({ ok: true, data: ordered });
}
