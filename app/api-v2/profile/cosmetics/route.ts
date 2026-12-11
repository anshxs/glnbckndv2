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
    const [catalogRes, ownedRes] = await Promise.all([
      supabaseAdmin
        .from('profile_cosmetics_catalog')
        .select(
          'id, kind, name, overlay_url, price_type, price_amount, play_product_id, sort_order',
        )
        .eq('is_active', true)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true }),
      supabaseAdmin
        .from('user_owned_cosmetics')
        .select('cosmetic_id')
        .eq('user_id', auth.user.id),
    ]);

    if (catalogRes.error) {
      return NextResponse.json(
        {
          error: 'Failed to load cosmetics catalog',
          message: catalogRes.error.message,
        },
        { status: 500 },
      );
    }

    const frames = [];
    const themes = [];
    for (const row of catalogRes.data ?? []) {
      const item = {
        id: String(row.id),
        name: String(row.name),
        overlayUrl: row.overlay_url ? String(row.overlay_url) : null,
        priceType: row.price_type ? String(row.price_type) : 'free',
        priceAmount: Number(row.price_amount ?? 0) || 0,
        playProductId: row.play_product_id ? String(row.play_product_id) : null,
      };
      if (row.kind === 'theme') {
        themes.push(item);
      } else if (row.kind === 'frame') {
        frames.push(item);
      }
    }

    const ownedIds = (ownedRes.data ?? [])
      .map((r) => String(r.cosmetic_id))
      .filter(Boolean);

    return NextResponse.json({ ok: true, data: { frames, themes, ownedIds } });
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

    const equippedIds = Array.from(
      new Set(
        (data ?? [])
          .flatMap((r) => [r.avatar_frame_id, r.profile_theme_id])
          .filter((x): x is string => Boolean(x)),
      ),
    );
    const paidIds = new Set<string>();
    const ownedPairs = new Set<string>();
    if (equippedIds.length > 0) {
      const [catRes, ownedRes] = await Promise.all([
        supabaseAdmin
          .from('profile_cosmetics_catalog')
          .select('id, price_type, price_amount')
          .in('id', equippedIds),
        supabaseAdmin
          .from('user_owned_cosmetics')
          .select('user_id, cosmetic_id')
          .in('user_id', ids)
          .in('cosmetic_id', equippedIds),
      ]);
      for (const c of catRes.data ?? []) {
        if (c.price_type !== 'free' && Number(c.price_amount ?? 0) > 0) {
          paidIds.add(String(c.id));
        }
      }
      for (const o of ownedRes.data ?? []) {
        ownedPairs.add(`${o.user_id}:${o.cosmetic_id}`);
      }
    }

    const byUserId: Record<
      string,
      { avatarFrameId: string | null; profileThemeId: string | null }
    > = {};
    for (const row of data ?? []) {
      if (row.user_id) {
        const uid = String(row.user_id);
        const rawF = row.avatar_frame_id ? String(row.avatar_frame_id) : null;
        const rawT = row.profile_theme_id ? String(row.profile_theme_id) : null;
        const f =
          rawF && (!paidIds.has(rawF) || ownedPairs.has(`${uid}:${rawF}`))
            ? rawF
            : null;
        const t =
          rawT && (!paidIds.has(rawT) || ownedPairs.has(`${uid}:${rawT}`))
            ? rawT
            : null;
        byUserId[uid] = { avatarFrameId: f, profileThemeId: t };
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

  let avatarFrameId = data?.avatar_frame_id
    ? String(data.avatar_frame_id)
    : null;
  let profileThemeId = data?.profile_theme_id
    ? String(data.profile_theme_id)
    : null;
  const checkSingle = [avatarFrameId, profileThemeId].filter(
    (x): x is string => Boolean(x),
  );
  if (checkSingle.length > 0) {
    const [catRes, ownedRes] = await Promise.all([
      supabaseAdmin
        .from('profile_cosmetics_catalog')
        .select('id, price_type, price_amount')
        .in('id', checkSingle),
      supabaseAdmin
        .from('user_owned_cosmetics')
        .select('cosmetic_id')
        .eq('user_id', targetUserId)
        .in('cosmetic_id', checkSingle),
    ]);
    const paidIds = new Set(
      (catRes.data ?? [])
        .filter((c) => c.price_type !== 'free' && Number(c.price_amount ?? 0) > 0)
        .map((c) => String(c.id)),
    );
    const ownedIds = new Set(
      (ownedRes.data ?? []).map((o) => String(o.cosmetic_id)),
    );
    if (
      avatarFrameId &&
      paidIds.has(avatarFrameId) &&
      !ownedIds.has(avatarFrameId)
    ) {
      avatarFrameId = null;
    }
    if (
      profileThemeId &&
      paidIds.has(profileThemeId) &&
      !ownedIds.has(profileThemeId)
    ) {
      profileThemeId = null;
    }
  }

  return NextResponse.json({
    ok: true,
    data: { avatarFrameId, profileThemeId },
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

  const frameId = body.avatarFrameId?.trim() || null;
  const themeId = body.profileThemeId?.trim() || null;
  const toCheck = [frameId, themeId].filter((x): x is string => Boolean(x));

  if (toCheck.length > 0) {
    const [catRes, ownedRes] = await Promise.all([
      supabaseAdmin
        .from('profile_cosmetics_catalog')
        .select('id, kind, price_type, price_amount')
        .in('id', toCheck)
        .eq('is_active', true),
      supabaseAdmin
        .from('user_owned_cosmetics')
        .select('cosmetic_id')
        .eq('user_id', auth.user.id)
        .in('cosmetic_id', toCheck),
    ]);

    if (catRes.error || ownedRes.error) {
      return NextResponse.json(
        { error: 'Ownership check failed', message: 'Please try again.' },
        { status: 500 },
      );
    }

    const catById = new Map(
      (catRes.data ?? []).map((r) => [String(r.id), r]),
    );
    const ownedSet = new Set(
      (ownedRes.data ?? []).map((r) => String(r.cosmetic_id)),
    );

    const checks: Array<{ id: string; expectedKind: 'frame' | 'theme' }> = [
      ...(frameId ? [{ id: frameId, expectedKind: 'frame' as const }] : []),
      ...(themeId ? [{ id: themeId, expectedKind: 'theme' as const }] : []),
    ];

    for (const { id, expectedKind } of checks) {
      const item = catById.get(id);
      if (!item || item.kind !== expectedKind) {
        return NextResponse.json(
          { error: 'Cosmetic not found', message: `Unknown item: ${id}` },
          { status: 404 },
        );
      }
      const isPaid =
        item.price_type !== 'free' && Number(item.price_amount ?? 0) > 0;
      if (isPaid && !ownedSet.has(id)) {
        return NextResponse.json(
          {
            error: 'Cosmetic locked',
            message: 'Purchase this style before equipping it.',
          },
          { status: 403 },
        );
      }
    }
  }

  const payload: Record<string, unknown> = {
    user_id: auth.user.id,
    updated_at: new Date().toISOString(),
  };
  if (body.avatarFrameId !== undefined) {
    payload.avatar_frame_id = frameId;
  }
  if (body.profileThemeId !== undefined) {
    payload.profile_theme_id = themeId;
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
