import { NextRequest, NextResponse } from 'next/server';

import { guardApiV2Request } from '@/lib/api-v2-guards';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type StrategyMapRow = {
  id: string;
  game_id: string | null;
  game_slug: string | null;
  name: string;
  image_url: string;
  coins_overlay_url: string | null;
  sort_order: number | null;
  is_active: boolean | null;
};

type StrategyPlaceRow = {
  id: string;
  map_id: string;
  slug: string;
  name: string;
  image_url: string | null;
  image_urls: string[] | null;
  sort_order: number | null;
  is_active: boolean | null;
};

type GameRow = {
  id: string;
  slug: string | null;
  name: string | null;
  icon_url: string | null;
};

function normalizeImages(
  imageUrl: string | null | undefined,
  imageUrls: string[] | null | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: unknown) => {
    const val = typeof raw === 'string' ? raw.trim() : '';
    if (!val || seen.has(val)) return;
    seen.add(val);
    out.push(val);
  };
  push(imageUrl);
  if (Array.isArray(imageUrls)) {
    for (const item of imageUrls) {
      push(item);
    }
  }
  return out;
}

function serializePlace(row: StrategyPlaceRow) {
  const images = normalizeImages(row.image_url, row.image_urls);
  return {
    id: row.id,
    map_id: row.map_id,
    slug: row.slug,
    name: row.name,
    image_url: images[0] ?? null,
    image_urls: images,
    sort_order: row.sort_order ?? 0,
  };
}

function serializeMap(
  row: StrategyMapRow,
  gamesById: Map<string, GameRow>,
  gamesBySlug: Map<string, GameRow>,
  placesCount: number,
  places?: ReturnType<typeof serializePlace>[],
) {
  const game =
    (row.game_id ? gamesById.get(row.game_id) : undefined) ??
    (row.game_slug ? gamesBySlug.get(row.game_slug.toLowerCase()) : undefined);
  return {
    id: row.id,
    name: row.name,
    game_id: row.game_id ?? game?.id ?? null,
    game_slug: row.game_slug ?? game?.slug ?? null,
    game_name: game?.name ?? null,
    game_icon_url: game?.icon_url ?? null,
    image_url: row.image_url,
    coins_overlay_url: row.coins_overlay_url ?? null,
    sort_order: row.sort_order ?? 0,
    places_count: placesCount,
    ...(places ? { places } : {}),
  };
}

async function fetchGamesLookup() {
  const { data } = await supabaseAdmin
    .from('games')
    .select('id, slug, name, icon_url');
  const rows = (data ?? []) as GameRow[];
  const byId = new Map<string, GameRow>();
  const bySlug = new Map<string, GameRow>();
  for (const g of rows) {
    if (g.id) byId.set(g.id, g);
    if (g.slug) bySlug.set(g.slug.toLowerCase(), g);
  }
  return { byId, bySlug };
}

/**
 * GET /api-v2/strategies/catalog
 *
 * Returns DB-backed strategy maps and their places (with game info and multi-image support).
 * Query params:
 *   - mapId: returns `{ map, places }` for a single map
 *   - gameId / gameSlug: filter maps to a specific game
 *   - includePlaces=1: include nested `places` arrays on each map
 */
export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;

  const { searchParams } = new URL(request.url);
  const mapId = searchParams.get('mapId')?.trim() || '';
  const gameId = searchParams.get('gameId')?.trim() || '';
  const gameSlug = searchParams.get('gameSlug')?.trim().toLowerCase() || '';
  const includePlaces =
    searchParams.get('includePlaces') === '1' ||
    searchParams.get('includePlaces') === 'true';

  try {
    if (mapId) {
      const cacheKey = `strategies:catalog:map:${mapId}`;
      const payload = await serverCache.getOrSetStale(
        cacheKey,
        60_000,
        10 * 60_000,
        async () => {
          const [mapRes, placesRes, gamesLookup] = await Promise.all([
            supabaseAdmin
              .from('strategy_maps')
              .select(
                'id, game_id, game_slug, name, image_url, coins_overlay_url, sort_order, is_active',
              )
              .eq('id', mapId)
              .eq('is_active', true)
              .maybeSingle(),
            supabaseAdmin
              .from('strategy_map_places')
              .select(
                'id, map_id, slug, name, image_url, image_urls, sort_order, is_active',
              )
              .eq('map_id', mapId)
              .eq('is_active', true)
              .order('sort_order', { ascending: true })
              .order('name', { ascending: true }),
            fetchGamesLookup(),
          ]);

          if (mapRes.error) throw mapRes.error;
          if (placesRes.error) throw placesRes.error;

          const places = ((placesRes.data ?? []) as StrategyPlaceRow[]).map(
            serializePlace,
          );
          const map = mapRes.data
            ? serializeMap(
                mapRes.data as StrategyMapRow,
                gamesLookup.byId,
                gamesLookup.bySlug,
                places.length,
              )
            : null;

          return { map, places };
        },
      );

      return NextResponse.json({ ok: true, data: payload });
    }

    const cacheKey = `strategies:catalog:list:${gameId}:${gameSlug}:${includePlaces ? 1 : 0}`;
    const payload = await serverCache.getOrSetStale(
      cacheKey,
      60_000,
      10 * 60_000,
      async () => {
        let mapsQuery = supabaseAdmin
          .from('strategy_maps')
          .select(
            'id, game_id, game_slug, name, image_url, coins_overlay_url, sort_order, is_active',
          )
          .eq('is_active', true)
          .order('sort_order', { ascending: true })
          .order('name', { ascending: true });

        if (gameId) mapsQuery = mapsQuery.eq('game_id', gameId);
        if (gameSlug) mapsQuery = mapsQuery.eq('game_slug', gameSlug);

        const placesPromise = includePlaces
          ? supabaseAdmin
              .from('strategy_map_places')
              .select(
                'id, map_id, slug, name, image_url, image_urls, sort_order, is_active',
              )
              .eq('is_active', true)
              .order('sort_order', { ascending: true })
              .order('name', { ascending: true })
          : supabaseAdmin
              .from('strategy_map_places')
              .select('id, map_id')
              .eq('is_active', true);

        const [mapsRes, placesRes, gamesLookup] = await Promise.all([
          mapsQuery,
          placesPromise,
          fetchGamesLookup(),
        ]);

        if (mapsRes.error) throw mapsRes.error;
        if (placesRes.error) throw placesRes.error;

        const counts = new Map<string, number>();
        const groupedPlaces = new Map<
          string,
          ReturnType<typeof serializePlace>[]
        >();

        for (const raw of (placesRes.data ?? []) as unknown as StrategyPlaceRow[]) {
          counts.set(raw.map_id, (counts.get(raw.map_id) ?? 0) + 1);
          if (includePlaces) {
            const list = groupedPlaces.get(raw.map_id) ?? [];
            list.push(serializePlace(raw));
            groupedPlaces.set(raw.map_id, list);
          }
        }

        const maps = ((mapsRes.data ?? []) as StrategyMapRow[]).map((row) =>
          serializeMap(
            row,
            gamesLookup.byId,
            gamesLookup.bySlug,
            counts.get(row.id) ?? 0,
            includePlaces ? (groupedPlaces.get(row.id) ?? []) : undefined,
          ),
        );

        const gamesMap = new Map<
          string,
          { id: string | null; slug: string | null; name: string; icon_url: string | null }
        >();
        for (const m of maps) {
          const key = m.game_id ?? m.game_slug ?? '';
          if (!key || gamesMap.has(key)) continue;
          gamesMap.set(key, {
            id: m.game_id,
            slug: m.game_slug,
            name: m.game_name ?? m.game_slug ?? 'Game',
            icon_url: m.game_icon_url,
          });
        }

        return {
          maps,
          games: Array.from(gamesMap.values()),
        };
      },
    );

    return NextResponse.json({ ok: true, data: payload });
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Failed to load strategy catalog';
    return NextResponse.json(
      { error: 'Failed to load strategy catalog', message },
      { status: 500 },
    );
  }
}
