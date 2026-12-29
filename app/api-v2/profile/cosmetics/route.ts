import { NextRequest, NextResponse } from 'next/server';

import {
  guardApiV2Request,
  readJsonBody,
} from '@/lib/api-v2-guards';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const COSMETICS_CATALOG_CACHE_KEY = 'profile_cosmetics:catalog_rows';
const COSMETICS_CATALOG_TTL_MS = 5 * 60_000;
const OFFICIAL_GLENN_IDS_CACHE_KEY = 'profile_cosmetics:official_glenn_ids';

/**
 * Returns user IDs for the official `@glenn` account (plus optional comma-separated
 * `OFFICIAL_GLENN_USER_IDS` env override). Cached for 5 minutes for zero DB overhead.
 */
async function getOfficialGlennUserIds(): Promise<Set<string>> {
  const envIds = (process.env.OFFICIAL_GLENN_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const dbIds = await serverCache.getOrSet(
    OFFICIAL_GLENN_IDS_CACHE_KEY,
    COSMETICS_CATALOG_TTL_MS,
    async () => {
      const { data } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, username')
        .ilike('username', 'glenn')
        .limit(5);
      return (data ?? [])
        .filter((r) => String(r.username ?? '').trim().toLowerCase() === 'glenn')
        .map((r) => String(r.id))
        .filter(Boolean);
    },
  );

  return new Set([...envIds, ...dbIds]);
}

type CatalogRow = {
  id: string;
  kind: string;
  name: string;
  overlay_url: string | null;
  price_type: string | null;
  price_amount: number | null;
  play_product_id: string | null;
  sort_order: number | null;
};

async function getCachedCatalogRows(): Promise<CatalogRow[]> {
  return serverCache.getOrSet(
    COSMETICS_CATALOG_CACHE_KEY,
    COSMETICS_CATALOG_TTL_MS,
    async () => {
      const { data, error } = await supabaseAdmin
        .from('profile_cosmetics_catalog')
        .select(
          'id, kind, name, overlay_url, price_type, price_amount, play_product_id, sort_order',
        )
        .eq('is_active', true)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true });
      if (error) throw error;
      return (data ?? []) as CatalogRow[];
    },
  );
}

export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;
  const auth = { user: guard.user };

  const { searchParams } = new URL(request.url);
  if (searchParams.get('catalog') === '1') {
    let catalogRows: CatalogRow[];
    try {
      catalogRows = await getCachedCatalogRows();
    } catch (e) {
      return NextResponse.json(
        {
          error: 'Failed to load cosmetics catalog',
          message: e instanceof Error ? e.message : 'Unknown error',
        },
        { status: 500 },
      );
    }

    const [ownedRes, officialIds] = await Promise.all([
      supabaseAdmin
        .from('user_owned_cosmetics')
        .select('cosmetic_id')
        .eq('user_id', auth.user.id),
      getOfficialGlennUserIds(),
    ]);
    const isOfficialGlenn = officialIds.has(auth.user.id);

    const frames = [];
    const themes = [];
    for (const row of catalogRows) {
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

    const ownedSet = new Set(
      (ownedRes.data ?? [])
        .map((r) => String(r.cosmetic_id))
        .filter(Boolean),
    );
    if (isOfficialGlenn) {
      for (const row of catalogRows) {
        if (row.id) ownedSet.add(String(row.id));
      }
    }
    const ownedIds = Array.from(ownedSet);

    return NextResponse.json(
      { ok: true, data: { frames, themes, ownedIds } },
      {
        headers: {
          'Cache-Control': 'private, max-age=60, stale-while-revalidate=300',
        },
      },
    );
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
      const catalogRows = await getCachedCatalogRows().catch(() => [] as CatalogRow[]);
      for (const c of catalogRows) {
        if (
          equippedIds.includes(c.id) &&
          c.price_type !== 'free' &&
          Number(c.price_amount ?? 0) > 0
        ) {
          paidIds.add(String(c.id));
        }
      }
      if (paidIds.size > 0) {
        const ownedRes = await supabaseAdmin
          .from('user_owned_cosmetics')
          .select('user_id, cosmetic_id')
          .in('user_id', ids)
          .in('cosmetic_id', Array.from(paidIds));
        for (const o of ownedRes.data ?? []) {
          ownedPairs.add(`${o.user_id}:${o.cosmetic_id}`);
        }
      }
    }

    const officialIds = await getOfficialGlennUserIds();

    const byUserId: Record<
      string,
      { avatarFrameId: string | null; profileThemeId: string | null }
    > = {};
    for (const row of data ?? []) {
      if (row.user_id) {
        const uid = String(row.user_id);
        const isOfficial = officialIds.has(uid);
        const rawF = row.avatar_frame_id ? String(row.avatar_frame_id) : null;
        const rawT = row.profile_theme_id ? String(row.profile_theme_id) : null;
        const f =
          rawF &&
          (isOfficial || !paidIds.has(rawF) || ownedPairs.has(`${uid}:${rawF}`))
            ? rawF
            : null;
        const t =
          rawT &&
          (isOfficial || !paidIds.has(rawT) || ownedPairs.has(`${uid}:${rawT}`))
            ? rawT
            : null;
        byUserId[uid] = { avatarFrameId: f, profileThemeId: t };
      }
    }

    return NextResponse.json(
      { ok: true, data: { byUserId } },
      {
        headers: {
          'Cache-Control': 'private, max-age=30, stale-while-revalidate=60',
        },
      },
    );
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
    const officialIds = await getOfficialGlennUserIds();
    if (!officialIds.has(targetUserId)) {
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
  }

  return NextResponse.json({
    ok: true,
    data: { avatarFrameId, profileThemeId },
  });
}

export async function POST(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;
  const auth = { user: guard.user };

  const body = await readJsonBody<{
    avatarFrameId?: string | null;
    profileThemeId?: string | null;
  }>(request);

  const frameId = body.avatarFrameId?.trim() || null;
  const themeId = body.profileThemeId?.trim() || null;
  const toCheck = [frameId, themeId].filter((x): x is string => Boolean(x));

  if (toCheck.length > 0) {
    const [catRes, ownedRes, officialIds] = await Promise.all([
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
      getOfficialGlennUserIds(),
    ]);
    const isOfficialGlenn = officialIds.has(auth.user.id);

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
      if (isPaid && !isOfficialGlenn && !ownedSet.has(id)) {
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
