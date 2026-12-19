import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

const USER_PUBLIC_COLS =
  'id, username, name, avatarurl, is_bluetick, is_redtick, isonline, lastseen, primary_game_id, squad';

interface TeamLink {
  label: string;
  url: string;
}

function inferLabel(url: string): string {
  const lower = url.toLowerCase();
  if (lower.includes('instagram.com')) return 'Instagram';
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) return 'YouTube';
  if (lower.includes('discord.')) return 'Discord';
  if (lower.includes('twitch.tv')) return 'Twitch';
  if (lower.includes('x.com') || lower.includes('twitter.com')) return 'X';
  return 'Link';
}

function normalizeLinks(rawLinks: unknown): TeamLink[] {
  const result: TeamLink[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(rawLinks)) return result;

  for (const item of rawLinks) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const url = String(obj.url ?? '').trim();
    if (!url) continue;
    const label = String(obj.label ?? '').trim() || inferLabel(url);
    if (!seen.has(url.toLowerCase())) {
      seen.add(url.toLowerCase());
      result.push({ label, url });
    }
  }
  return result;
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const nowMs = Date.now();
  const { searchParams } = new URL(request.url);
  const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '12', 10) || 12, 1), 40);
  const offset = Math.max(parseInt(searchParams.get('offset') || '0', 10) || 0, 0);
  const isInitialPage = offset === 0;

  const [myCardRes, myUserRes, followingRes, interactionsRes, cardsRes, gamesRes] =
    await Promise.all([
      isInitialPage
        ? supabaseAdmin
            .from('team_builder_cards')
            .select('user_id, roles, description, links, is_active, updated_at')
            .eq('user_id', userId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      isInitialPage
        ? supabaseAdmin
            .from('sensitive_userdata')
            .select(USER_PUBLIC_COLS)
            .eq('id', userId)
            .maybeSingle()
        : Promise.resolve({ data: null }),
      isInitialPage
        ? supabaseAdmin
            .from('followers')
            .select('following_id')
            .eq('follower_id', userId)
        : Promise.resolve({ data: [] }),
      supabaseAdmin
        .from('team_builder_interactions')
        .select('actor_id, target_id, action, dismissed_until, updated_at')
        .or(`actor_id.eq.${userId},target_id.eq.${userId}`)
        .order('updated_at', { ascending: false }),
      supabaseAdmin
        .from('team_builder_cards')
        .select('user_id, roles, description, links, is_active, updated_at')
        .eq('is_active', true)
        .order('updated_at', { ascending: false })
        .range(offset, offset + limit - 1),
      supabaseAdmin.from('games').select('id, name, icon_url, slug'),
    ]);

  const gamesById = new Map<string, Record<string, unknown>>();
  for (const g of gamesRes.data ?? []) {
    if (g.id) gamesById.set(String(g.id), g as Record<string, unknown>);
  }

  const followedUserIds = (followingRes.data ?? [])
    .map((r) => r.following_id?.toString())
    .filter((id): id is string => Boolean(id));

  const hiddenIds = new Set<string>();
  const savedIds: string[] = [];
  const dismissedIds: string[] = [];
  const messageIds: string[] = [];

  for (const row of interactionsRes.data ?? []) {
    const actorId = row.actor_id?.toString();
    const targetId = row.target_id?.toString();
    const action = row.action?.toString();

    if (actorId === userId && targetId) {
      if (action === 'dismissed') {
        const untilRaw = row.dismissed_until?.toString();
        const untilMs = untilRaw
          ? Date.parse(untilRaw)
          : row.updated_at
            ? Date.parse(String(row.updated_at)) + THIRTY_DAYS_MS
            : nowMs + THIRTY_DAYS_MS;
        if (untilMs > nowMs) {
          hiddenIds.add(targetId);
          dismissedIds.push(targetId);
        }
      } else {
        hiddenIds.add(targetId);
        if (action === 'saved') {
          savedIds.push(targetId);
        }
      }
    }

    if (action === 'messaged') {
      const otherId = actorId === userId ? targetId : actorId;
      if (otherId && otherId !== userId) {
        messageIds.push(otherId);
      }
    }
  }

  const cardRows = cardsRes.data ?? [];
  const cardByUserId = new Map<string, Record<string, unknown>>();
  for (const c of cardRows) {
    if (c.user_id) cardByUserId.set(String(c.user_id), c as Record<string, unknown>);
  }

  const allLookupIds = Array.from(
    new Set([
      ...cardRows.map((c) => String(c.user_id)),
      ...(isInitialPage ? [...savedIds, ...dismissedIds, ...messageIds] : []),
    ]),
  ).filter((id) => id && id !== userId);

  const usersById = new Map<string, Record<string, unknown>>();
  const ignByUserId = new Map<string, string>();
  const profileLookupIds = Array.from(new Set([userId, ...allLookupIds]));
  if (profileLookupIds.length > 0) {
    const [{ data: lookupUsers }, { data: gameProfiles }] = await Promise.all([
      allLookupIds.length > 0
        ? supabaseAdmin
            .from('sensitive_userdata')
            .select(USER_PUBLIC_COLS)
            .in('id', allLookupIds)
        : Promise.resolve({ data: [] }),
      supabaseAdmin
        .from('user_game_profiles')
        .select('user_id, game_id, player_name')
        .in('user_id', profileLookupIds),
    ]);
    for (const u of lookupUsers ?? []) {
      if (u.id) usersById.set(String(u.id), u as Record<string, unknown>);
    }

    const profilesByUser = new Map<
      string,
      Array<{ game_id?: string | null; player_name?: string | null }>
    >();
    for (const gp of gameProfiles ?? []) {
      const uid = gp.user_id ? String(gp.user_id) : '';
      if (!uid) continue;
      const list = profilesByUser.get(uid) ?? [];
      list.push(gp);
      profilesByUser.set(uid, list);
    }

    const pickIgn = (uid: string, primaryGameId: string | null) => {
      const list = profilesByUser.get(uid) ?? [];
      const primaryMatch = primaryGameId
        ? list.find(
            (p) =>
              String(p.game_id ?? '') === primaryGameId &&
              String(p.player_name ?? '').trim().length > 0,
          )
        : undefined;
      const anyMatch = list.find(
        (p) => String(p.player_name ?? '').trim().length > 0,
      );
      const chosen = (primaryMatch ?? anyMatch)?.player_name?.toString().trim();
      if (chosen) ignByUserId.set(uid, chosen);
    };

    if (myUserRes.data) {
      pickIgn(
        userId,
        myUserRes.data.primary_game_id
          ? String(myUserRes.data.primary_game_id)
          : null,
      );
    }
    for (const [uid, u] of usersById.entries()) {
      pickIgn(uid, u.primary_game_id ? String(u.primary_game_id) : null);
    }
  }

  const mergeCardWithUser = (
    uid: string,
    cardRow?: Record<string, unknown> | null,
    userRow?: Record<string, unknown> | null,
  ) => {
    if (!userRow) return null;
    const gameId = userRow.primary_game_id ? String(userRow.primary_game_id) : null;
    return {
      ...userRow,
      id: uid,
      primary_game: gameId ? gamesById.get(gameId) ?? null : null,
      primary_ign: ignByUserId.get(uid) ?? null,
      team_builder_enabled: cardRow ? cardRow.is_active === true : false,
      team_roles: Array.isArray(cardRow?.roles) ? cardRow!.roles : [],
      team_description: String(cardRow?.description ?? ''),
      team_links: normalizeLinks(cardRow?.links),
    };
  };

  const mapOrdered = (ids: string[]) =>
    Array.from(new Set(ids))
      .map((id) =>
        mergeCardWithUser(id, cardByUserId.get(id) ?? null, usersById.get(id) ?? null),
      )
      .filter(Boolean);

  const cards = cardRows
    .filter((c) => c.user_id && String(c.user_id) !== userId && !hiddenIds.has(String(c.user_id)))
    .map((c) => {
      const uid = String(c.user_id);
      return mergeCardWithUser(
        uid,
        c as Record<string, unknown>,
        usersById.get(uid) ?? null,
      );
    })
    .filter(Boolean);

  const hasMore = cardRows.length === limit;

  return NextResponse.json({
    ok: true,
    data: {
      ...(isInitialPage
        ? {
            currentUser: mergeCardWithUser(
              userId,
              (myCardRes.data as Record<string, unknown>) ?? null,
              (myUserRes.data as Record<string, unknown>) ?? null,
            ),
            followedUserIds,
            savedUsers: mapOrdered(savedIds),
            dismissedUsers: mapOrdered(dismissedIds),
            messageUsers: mapOrdered(messageIds),
          }
        : {}),
      cards,
      hasMore,
      nextOffset: offset + cardRows.length,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    targetId?: string;
    action?: string;
    roles?: string[];
    description?: string;
    links?: Array<{ label?: string; url?: string }>;
    isActive?: boolean;
  }>(request);

  const action = body.action?.trim();

  if (action === 'upsert_profile') {
    const roles = Array.isArray(body.roles)
      ? body.roles.map((r) => String(r).trim()).filter(Boolean)
      : [];
    const description = String(body.description ?? '').trim();
    const links = normalizeLinks(body.links);
    const isActive = body.isActive !== false;

    const { error } = await supabaseAdmin.from('team_builder_cards').upsert(
      {
        user_id: auth.user.id,
        roles,
        description,
        links,
        is_active: isActive,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    );

    if (error) {
      return NextResponse.json(
        { error: 'Failed to save Team Builder card', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  const targetId = body.targetId?.trim();
  if (!targetId || !action) {
    return NextResponse.json(
      { error: 'targetId and action are required' },
      { status: 400 },
    );
  }

  const now = new Date();
  const dismissedUntil =
    action === 'dismissed'
      ? new Date(now.getTime() + THIRTY_DAYS_MS).toISOString()
      : null;

  const { error } = await supabaseAdmin
    .from('team_builder_interactions')
    .upsert(
      {
        actor_id: auth.user.id,
        target_id: targetId,
        action,
        dismissed_until: dismissedUntil,
        updated_at: now.toISOString(),
      },
      { onConflict: 'actor_id,target_id' },
    );

  if (error) {
    return NextResponse.json(
      { error: 'Failed to save interaction', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}

export async function DELETE(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const targetId = searchParams.get('targetId')?.trim();
  if (!targetId) {
    return NextResponse.json(
      { error: 'targetId is required' },
      { status: 400 },
    );
  }

  const { error } = await supabaseAdmin
    .from('team_builder_interactions')
    .delete()
    .eq('actor_id', auth.user.id)
    .eq('target_id', targetId);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to remove interaction', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
