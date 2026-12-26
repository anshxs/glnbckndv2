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

type CatalogRow = {
  id: string;
  price_type: string | null;
  price_amount: number | null;
};

async function getPaidCosmeticIds(): Promise<Set<string>> {
  const rows = await serverCache.getOrSet(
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
  const paid = new Set<string>();
  for (const r of rows) {
    if (r.price_type !== 'free' && Number(r.price_amount ?? 0) > 0) {
      paid.add(String(r.id));
    }
  }
  return paid;
}

/**
 * POST /api-v3/users/batch
 *
 * Consolidated batch hydration endpoint replacing separate:
 *   POST /api-v2/users/batch (primary_game icon + basic profile)
 *   GET  /api-v2/profile/cosmetics?userIds=... (avatar frame + profile theme)
 *
 * Cuts avatar scroll Fluid Compute invocations in half across the entire app.
 */
export async function POST(request: NextRequest) {
  const [guard, body] = await Promise.all([
    guardApiV2Request(request),
    readJsonBody<{ userIds?: string[]; includeCosmetics?: boolean }>(request),
  ]);
  if (guard.response) return guard.response;

  const userIds = Array.from(
    new Set(
      (Array.isArray(body.userIds) ? body.userIds : [])
        .map((id) => String(id).trim())
        .filter(Boolean),
    ),
  ).slice(0, 100);

  if (userIds.length === 0) {
    return NextResponse.json({
      ok: true,
      apiVersion: 'v3',
      data: { users: {}, cosmetics: {} },
    });
  }

  const includeCosmetics = body.includeCosmetics !== false;

  try {
    const [usersRes, cosRes, paidIds] = await Promise.all([
      supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'id, name, username, avatarurl, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
        )
        .in('id', userIds),
      includeCosmetics
        ? supabaseAdmin
            .from('user_cosmetics')
            .select('user_id, avatar_frame_id, profile_theme_id')
            .in('user_id', userIds)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>>, error: null }),
      includeCosmetics
        ? getPaidCosmeticIds().catch(() => new Set<string>())
        : Promise.resolve(new Set<string>()),
    ]);

    if (usersRes.error) {
      return NextResponse.json(
        { error: 'Failed to load users', message: usersRes.error.message },
        { status: 500 },
      );
    }

    const users: Record<string, unknown> = {};
    for (const row of usersRes.data ?? []) {
      if (row.id) users[String(row.id)] = row;
    }

    const cosmetics: Record<
      string,
      { avatarFrameId: string | null; profileThemeId: string | null }
    > = {};

    if (includeCosmetics && !cosRes.error) {
      const equippedPaidIds = new Set<string>();
      for (const row of cosRes.data ?? []) {
        const rawF = row.avatar_frame_id ? String(row.avatar_frame_id) : null;
        const rawT = row.profile_theme_id ? String(row.profile_theme_id) : null;
        if (rawF && paidIds.has(rawF)) equippedPaidIds.add(rawF);
        if (rawT && paidIds.has(rawT)) equippedPaidIds.add(rawT);
      }

      const ownedPairs = new Set<string>();
      if (equippedPaidIds.size > 0) {
        const { data: ownedRows } = await supabaseAdmin
          .from('user_owned_cosmetics')
          .select('user_id, cosmetic_id')
          .in('user_id', userIds)
          .in('cosmetic_id', Array.from(equippedPaidIds));
        for (const o of ownedRows ?? []) {
          ownedPairs.add(`${o.user_id}:${o.cosmetic_id}`);
        }
      }

      for (const row of cosRes.data ?? []) {
        if (!row.user_id) continue;
        const uid = String(row.user_id);
        const rawF = row.avatar_frame_id ? String(row.avatar_frame_id) : null;
        const rawT = row.profile_theme_id ? String(row.profile_theme_id) : null;
        cosmetics[uid] = {
          avatarFrameId:
            rawF && (!paidIds.has(rawF) || ownedPairs.has(`${uid}:${rawF}`))
              ? rawF
              : null,
          profileThemeId:
            rawT && (!paidIds.has(rawT) || ownedPairs.has(`${uid}:${rawT}`))
              ? rawT
              : null,
        };
      }
    }

    return NextResponse.json(
      { ok: true, apiVersion: 'v3', data: { users, cosmetics } },
      {
        headers: {
          'Cache-Control': 'private, max-age=30, stale-while-revalidate=60',
        },
      },
    );
  } catch (err) {
    console.error('[api-v3/users/batch] POST error:', err);
    return NextResponse.json(
      {
        error: 'Failed to load batch users',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
