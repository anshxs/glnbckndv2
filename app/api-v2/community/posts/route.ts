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

  const userId = auth.user.id;
  const { searchParams } = new URL(request.url);
  const postId = searchParams.get('id')?.trim();
  if (postId) {
    const { data, error } = await supabaseAdmin
      .from('community_messages')
      .select('*')
      .eq('id', postId)
      .maybeSingle();
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load post', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? null });
  }

  const mode = searchParams.get('mode')?.trim();
  if (mode === 'recent_senders') {
    const { data, error } = await supabaseAdmin
      .from('community_messages')
      .select('user_id')
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load recent senders', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  const organizationId = searchParams.get('organizationId')?.trim();
  if (organizationId) {
    const { data, error } = await supabaseAdmin
      .from('community_messages')
      .select('id, text, image_url, image_urls, likes, comments, created_at')
      .eq('organization_id', organizationId)
      .order('created_at', { ascending: false })
      .limit(30);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load organization posts', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  const targetUserId = searchParams.get('userId')?.trim();
  const allForAuthor = searchParams.get('all') === 'true';
  if (targetUserId) {
    const resolvedUserId = targetUserId === 'me' ? userId : targetUserId;
    if (allForAuthor) {
      const { data, error } = await supabaseAdmin
        .from('community_messages')
        .select('*')
        .eq('user_id', resolvedUserId)
        .order('created_at', { ascending: false })
        .limit(40);
      if (error) {
        return NextResponse.json(
          { error: 'Failed to load user posts', message: error.message },
          { status: 500 },
        );
      }
      return NextResponse.json({ ok: true, data: data ?? [] });
    }
    const { data, error } = await supabaseAdmin
      .from('community_messages')
      .select('avatar_url, name')
      .eq('user_id', resolvedUserId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load user message info', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? null });
  }

  const rawLimit = Number(searchParams.get('limit') ?? '10');
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100)
    : 10;
  const before = searchParams.get('before')?.trim();

  let messagesData: Record<string, unknown>[] = [];

  if (before) {
    const { data, error } = await supabaseAdmin
      .from('community_messages')
      .select('*')
      .lt('created_at', before)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load community posts', message: error.message },
        { status: 500 },
      );
    }
    messagesData = (data ?? []) as Record<string, unknown>[];
  } else {
    let priorityData: Record<string, unknown>[] = [];
    const priorityIds = new Set<string>();

    const { data: followingRows } = await supabaseAdmin
      .from('followers')
      .select('following_id')
      .eq('follower_id', userId);

    const feedUserIds = Array.from(
      new Set([
        userId,
        ...(followingRows ?? [])
          .map((r) => r.following_id?.toString())
          .filter((id): id is string => Boolean(id)),
      ]),
    );

    if (feedUserIds.length > 0) {
      const twoDaysAgo = new Date(Date.now() - 2 * 86400_000).toISOString();
      const { data: priorityRes } = await supabaseAdmin
        .from('community_messages')
        .select('*')
        .in('user_id', feedUserIds)
        .gte('created_at', twoDaysAgo)
        .order('created_at', { ascending: false })
        .limit(limit);

      priorityData = (priorityRes ?? []) as Record<string, unknown>[];
      for (const m of priorityData) {
        if (m.id) priorityIds.add(String(m.id));
      }
    }

    const { data: generalRes, error: generalErr } = await supabaseAdmin
      .from('community_messages')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(limit + priorityData.length);

    if (generalErr) {
      return NextResponse.json(
        { error: 'Failed to load community posts', message: generalErr.message },
        { status: 500 },
      );
    }

    const generalData = ((generalRes ?? []) as Record<string, unknown>[]).filter(
      (m) => !priorityIds.has(String(m.id ?? '')),
    );
    messagesData = [...priorityData, ...generalData];
  }

  if (messagesData.length === 0) {
    return NextResponse.json({ ok: true, data: [] });
  }

  const userIds = Array.from(
    new Set(
      messagesData
        .map((m) => m.user_id?.toString())
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const orgIds = Array.from(
    new Set(
      messagesData
        .map((m) => m.organization_id?.toString())
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const messageIds = messagesData
    .map((m) => m.id?.toString())
    .filter((id): id is string => Boolean(id));

  const [usersRes, orgsRes, likesRes] = await Promise.all([
    userIds.length > 0
      ? supabaseAdmin
          .from('sensitive_userdata')
          .select(
            'id, name, avatarurl, username, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
          )
          .in('id', userIds)
      : Promise.resolve({ data: [] }),
    orgIds.length > 0
      ? supabaseAdmin
          .from('organizations')
          .select('id, name, logo_url, is_verified')
          .in('id', orgIds)
      : Promise.resolve({ data: [] }),
    messageIds.length > 0
      ? supabaseAdmin
          .from('community_likes')
          .select('message_id')
          .eq('user_id', userId)
          .in('message_id', messageIds)
      : Promise.resolve({ data: [] }),
  ]);

  const usersMap = new Map<string, unknown>();
  for (const u of usersRes.data ?? []) {
    if (u.id) usersMap.set(String(u.id), u);
  }
  const orgsMap = new Map<string, unknown>();
  for (const o of orgsRes.data ?? []) {
    if (o.id) orgsMap.set(String(o.id), o);
  }
  const likedIds = new Set(
    (likesRes.data ?? []).map((l) => String(l.message_id ?? '')),
  );

  const enriched = messagesData.map((m) => ({
    ...m,
    sensitive_userdata: m.user_id ? usersMap.get(String(m.user_id)) ?? null : null,
    organization: m.organization_id
      ? orgsMap.get(String(m.organization_id)) ?? null
      : null,
    is_liked: likedIds.has(String(m.id ?? '')),
  }));

  return NextResponse.json({ ok: true, data: enriched });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const body = await readJsonBody<{
    text?: string;
    imageUrls?: string[];
    organizationId?: string | null;
  }>(request);

  const urls = Array.isArray(body.imageUrls)
    ? body.imageUrls.map((u) => String(u).trim()).filter(Boolean)
    : [];
  const text = (body.text ?? '').trim();

  if (urls.length === 0) {
    return NextResponse.json(
      { error: 'Please add an image to create a post' },
      { status: 400 },
    );
  }
  if (!text) {
    return NextResponse.json(
      { error: 'Please add a description' },
      { status: 400 },
    );
  }

  const { data: userData } = await supabaseAdmin
    .from('sensitive_userdata')
    .select(
      'name, username, avatarurl, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
    )
    .eq('id', userId)
    .single();

  const now = new Date().toISOString();
  const insertPayload: Record<string, unknown> = {
    user_id: userId,
    text,
    image_url: urls[0],
    image_urls: urls,
    created_at: now,
    updated_at: now,
  };
  if (body.organizationId?.trim()) {
    insertPayload.organization_id = body.organizationId.trim();
  }

  const { data: inserted, error } = await supabaseAdmin
    .from('community_messages')
    .insert(insertPayload)
    .select()
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to create post', message: error.message },
      { status: 500 },
    );
  }

  const displayName =
    (userData?.name as string | undefined)?.trim() ||
    (userData?.username as string | undefined) ||
    'User';
  const primaryGame = (
    userData as { primary_game?: { icon_url?: string } | null } | null
  )?.primary_game;

  return NextResponse.json({
    ok: true,
    data: {
      ...inserted,
      name: displayName,
      avatar_url: userData?.avatarurl ?? null,
      rank: userData?.rank != null ? String(userData.rank) : null,
      is_bluetick: userData?.is_bluetick ?? false,
      is_redtick: userData?.is_redtick ?? false,
      primary_game_icon_url: primaryGame?.icon_url ?? null,
    },
  });
}

export async function PATCH(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    messageId?: string;
  }>(request);

  const messageId = body.messageId?.trim();
  if (!messageId) {
    return NextResponse.json(
      { error: 'messageId is required' },
      { status: 400 },
    );
  }

  if (body.action === 'like') {
    const { error } = await supabaseAdmin.from('community_likes').upsert({
      message_id: messageId,
      user_id: auth.user.id,
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to like post', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'unlike') {
    const { error } = await supabaseAdmin
      .from('community_likes')
      .delete()
      .eq('message_id', messageId)
      .eq('user_id', auth.user.id);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to unlike post', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}

export async function DELETE(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const messageId = searchParams.get('messageId')?.trim();
  if (!messageId) {
    return NextResponse.json(
      { error: 'messageId is required' },
      { status: 400 },
    );
  }

  const { error } = await supabaseAdmin
    .from('community_messages')
    .delete()
    .eq('id', messageId)
    .eq('user_id', auth.user.id);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to delete post', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
