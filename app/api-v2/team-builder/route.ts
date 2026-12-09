import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CARD_USER_COLS =
  'id, username, name, avatarurl, is_bluetick, is_redtick, isonline, lastseen, team_roles, team_instagram_url, team_youtube_url, team_description';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;

  const [meRes, followingRes, interactionsRes, candidatesRes] = await Promise.all([
    supabaseAdmin
      .from('sensitive_userdata')
      .select(
        'username, name, avatarurl, is_bluetick, is_redtick, team_roles, team_instagram_url, team_youtube_url, team_description, team_builder_enabled',
      )
      .eq('id', userId)
      .maybeSingle(),
    supabaseAdmin
      .from('followers')
      .select('following_id')
      .eq('follower_id', userId),
    supabaseAdmin
      .from('team_builder_interactions')
      .select('actor_id, target_id, action, updated_at')
      .or(`actor_id.eq.${userId},target_id.eq.${userId}`)
      .order('updated_at', { ascending: false }),
    supabaseAdmin
      .from('sensitive_userdata')
      .select(CARD_USER_COLS)
      .eq('team_builder_enabled', true)
      .limit(80),
  ]);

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
      hiddenIds.add(targetId);
    }
    if (action === 'saved' && actorId === userId && targetId) {
      savedIds.push(targetId);
    }
    if (action === 'dismissed' && actorId === userId && targetId) {
      dismissedIds.push(targetId);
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
  const usersById = new Map<string, unknown>();
  if (allLookupIds.length > 0) {
    const { data: lookupUsers } = await supabaseAdmin
      .from('sensitive_userdata')
      .select(CARD_USER_COLS)
      .in('id', allLookupIds);
    for (const u of lookupUsers ?? []) {
      if (u.id) usersById.set(String(u.id), u);
    }
  }

  const mapOrdered = (ids: string[]) =>
    Array.from(new Set(ids))
      .map((id) => usersById.get(id))
      .filter(Boolean);

  const cards = (candidatesRes.data ?? []).filter(
    (u) => u.id && u.id !== userId && !hiddenIds.has(String(u.id)),
  );

  return NextResponse.json({
    ok: true,
    data: {
      currentUser: meRes.data ?? null,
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

  const body = await readJsonBody<{ targetId?: string; action?: string }>(
    request,
  );
  const targetId = body.targetId?.trim();
  const action = body.action?.trim();
  if (!targetId || !action) {
    return NextResponse.json(
      { error: 'targetId and action are required' },
      { status: 400 },
    );
  }

  const { error } = await supabaseAdmin
    .from('team_builder_interactions')
    .upsert(
      {
        actor_id: auth.user.id,
        target_id: targetId,
        action,
        updated_at: new Date().toISOString(),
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
