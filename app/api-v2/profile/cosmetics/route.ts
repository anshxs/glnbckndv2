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
  if (searchParams.get('catalog') === '1') {
    const { data: catalogRows, error: catalogError } = await supabaseAdmin
      .from('profile_cosmetics_catalog')
      .select('id, kind, name, overlay_url, colors, glow_color, accent_color, sort_order')
      .eq('is_active', true)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });

    if (catalogError) {
      return NextResponse.json(
        { error: 'Failed to load cosmetics catalog', message: catalogError.message },
        { status: 500 },
      );
    }

    const frames = [];
    const themes = [];
    for (const row of catalogRows ?? []) {
      const item = {
        id: String(row.id),
        name: String(row.name),
        overlayUrl: row.overlay_url ? String(row.overlay_url) : null,
        colors: Array.isArray(row.colors) ? row.colors.map(String) : [],
        glowColor: row.glow_color ? String(row.glow_color) : null,
        accentColor: row.accent_color ? String(row.accent_color) : null,
      };
      if (row.kind === 'theme') {
        themes.push(item);
      } else if (row.kind === 'frame') {
        frames.push(item);
      }
    }

    return NextResponse.json({ ok: true, data: { frames, themes } });
  }

  const userIdsParam = searchParams.get('userIds')?.trim();
  const userIdParam = searchParams.get('userId')?.trim();

  if (userIdsParam) {
    const ids = Array.from(
      new Set(
        userIdsParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ).slice(0, 100);

    if (ids.length === 0) {
      return NextResponse.json({ ok: true, data: { byUserId: {} } });
    }

    const { data, error } = await supabaseAdmin
      .from('user_cosmetics')
      .select('user_id, avatar_frame_id, profile_theme_id')
      .in('user_id', ids);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load cosmetics', message: error.message },
        { status: 500 },
      );
    }

    const byUserId: Record<
      string,
      { avatarFrameId: string | null; profileThemeId: string | null }
    > = {};
    for (const row of data ?? []) {
      if (row.user_id) {
        byUserId[String(row.user_id)] = {
          avatarFrameId: row.avatar_frame_id
            ? String(row.avatar_frame_id)
            : null,
          profileThemeId: row.profile_theme_id
            ? String(row.profile_theme_id)
            : null,
        };
      }
    }

    return NextResponse.json({ ok: true, data: { byUserId } });
  }

  const targetUserId = userIdParam || auth.user.id;
  const { data, error } = await supabaseAdmin
    .from('user_cosmetics')
    .select('avatar_frame_id, profile_theme_id')
    .eq('user_id', targetUserId)
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load cosmetics', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    data: {
      avatarFrameId: data?.avatar_frame_id
        ? String(data.avatar_frame_id)
        : null,
      profileThemeId: data?.profile_theme_id
        ? String(data.profile_theme_id)
        : null,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    avatarFrameId?: string | null;
    profileThemeId?: string | null;
  }>(request);

  const payload: Record<string, unknown> = {
    user_id: auth.user.id,
    updated_at: new Date().toISOString(),
  };
  if (body.avatarFrameId !== undefined) {
    payload.avatar_frame_id = body.avatarFrameId?.trim() || null;
  }
  if (body.profileThemeId !== undefined) {
    payload.profile_theme_id = body.profileThemeId?.trim() || null;
  }

  const { error } = await supabaseAdmin
    .from('user_cosmetics')
    .upsert(payload, { onConflict: 'user_id' });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to save cosmetics', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
