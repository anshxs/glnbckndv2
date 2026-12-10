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

const CARD_USER_COLS =
  'id, username, name, avatarurl, is_bluetick, is_redtick, isonline, lastseen, primary_game_id, squad, team_roles, team_links, team_instagram_url, team_youtube_url, team_description';

interface TeamLink {
  label: string;
  url: string;
}

function normalizeLinks(rawLinks: unknown, ig?: unknown, yt?: unknown): TeamLink[] {
  const result: TeamLink[] = [];
  const seen = new Set<string>();

  if (Array.isArray(rawLinks)) {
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
  }

  const igUrl = String(ig ?? '').trim();
  if (igUrl && !seen.has(igUrl.toLowerCase())) {
    seen.add(igUrl.toLowerCase());
    result.push({ label: 'Instagram', url: igUrl });
  }

  const ytUrl = String(yt ?? '').trim();
  if (ytUrl && !seen.has(ytUrl.toLowerCase())) {
    seen.add(ytUrl.toLowerCase());
    result.push({ label: 'YouTube', url: ytUrl });
  }

  return result;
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

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const nowMs = Date.now();

  const [meRes, followingRes, interactionsRes, candidatesRes, gamesRes] =
    await Promise.all([
      supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'id, username, name, avatarurl, is_bluetick, is_redtick, primary_game_id, squad, team_roles, team_links, team_instagram_url, team_youtube_url, team_description, team_builder_enabled',
        )
        .eq('id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('followers')
        .select('following_id')
        .eq('follower_id', userId),
      supabaseAdmin
        .from('team_builder_interactions')
        .select('actor_id, target_id, action, dismissed_until, updated_at')
        .or(`actor_id.eq.${userId},target_id.eq.${userId}`)
        .order('updated_at', { ascending: false }),
      supabaseAdmin
        .from('sensitive_userdata')
        .select(CARD_USER_COLS)
        .eq('team_builder_enabled', true)
        .limit(100),
      supabaseAdmin.from('games').select('id, name, icon_url, slug'),
    ]);

  const gamesById = new Map<string, Record<string, unknown>>();
  for (const g of gamesRes.data ?? []) {
    if (g.id) gamesById.set(String(g.id), g as Record<string, unknown>);
  }

  const enrichUser = (u: Record<string, unknown> | null) => {
    if (!u) return null;
    const gameId = u.primary_game_id ? String(u.primary_game_id) : null;
    return {
      ...u,
      primary_game: gameId ? gamesById.get(gameId) ?? null : null,
      team_links: normalizeLinks(
        u.team_links,
        u.team_instagram_url,
        u.team_youtube_url,
      ),
    };
  };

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

  const allLookupIds = Array.from(
    new Set([...savedIds, ...dismissedIds, ...messageIds]),
  );
  const usersById = new Map<string, Record<string, unknown>>();
  if (allLookupIds.length > 0) {
    const { data: lookupUsers } = await supabaseAdmin
      .from('sensitive_userdata')
      .select(CARD_USER_COLS)
      .in('id', allLookupIds);
    for (const u of lookupUsers ?? []) {
      if (u.id) {
        const enriched = enrichUser(u as Record<string, unknown>);
        if (enriched) usersById.set(String(u.id), enriched);
      }
    }
  }

  const mapOrdered = (ids: string[]) =>
    Array.from(new Set(ids))
      .map((id) => usersById.get(id))
      .filter(Boolean);

  const cards = (candidatesRes.data ?? [])
    .filter((u) => u.id && u.id !== userId && !hiddenIds.has(String(u.id)))
    .map((u) => enrichUser(u as Record<string, unknown>))
    .filter(Boolean);

  return NextResponse.json({
    ok: true,
    data: {
      currentUser: enrichUser((meRes.data as Record<string, unknown>) ?? null),
      followedUserIds,
      cards,
      savedUsers: mapOrdered(savedIds),
      dismissedUsers: mapOrdered(dismissedIds),
      messageUsers: mapOrdered(messageIds),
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
  }>(request);

  const action = body.action?.trim();

  if (action === 'upsert_profile') {
    const roles = Array.isArray(body.roles)
      ? body.roles.map((r) => String(r).trim()).filter(Boolean)
      : [];
    const description = String(body.description ?? '').trim();
    const links = normalizeLinks(body.links);

    const igLink =
      links.find((l) => l.url.toLowerCase().includes('instagram.com'))?.url ??
      null;
    const ytLink =
      links.find(
        (l) =>
          l.url.toLowerCase().includes('youtube.com') ||
          l.url.toLowerCase().includes('youtu.be'),
      )?.url ?? null;

    const { error } = await supabaseAdmin
      .from('sensitive_userdata')
      .update({
        team_builder_enabled: true,
        team_roles: roles,
        team_description: description,
        team_links: links,
        team_instagram_url: igLink,
        team_youtube_url: ytLink,
      })
      .eq('id', auth.user.id);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to save Team Builder profile', message: error.message },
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
