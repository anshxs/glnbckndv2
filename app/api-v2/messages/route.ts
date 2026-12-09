import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import {
  createUserSupabaseClient,
  extractBearerToken,
  supabaseAdmin,
} from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function getBlockedIdsForUser(userId: string): Promise<Set<string>> {
  const { data } = await supabaseAdmin
    .from('blocked_users')
    .select('blocked_id, blocker_id')
    .or(`blocker_id.eq.${userId},blocked_id.eq.${userId}`);

  const blocked = new Set<string>();
  for (const row of data ?? []) {
    if (row.blocker_id === userId && row.blocked_id) {
      blocked.add(String(row.blocked_id));
    } else if (row.blocker_id) {
      blocked.add(String(row.blocker_id));
    }
  }
  return blocked;
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const { searchParams } = new URL(request.url);
  const type = searchParams.get('type')?.trim() || 'conversations';

  if (type === 'conversations') {
    const token = extractBearerToken(request);
    const client = token ? createUserSupabaseClient(token) : supabaseAdmin;
    const { data, error } = await client.rpc('get_user_conversations', {
      user_uuid: userId,
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load conversations', message: error.message },
        { status: 500 },
      );
    }

    const rows = Array.isArray(data)
      ? data.map((r) => ({ ...(r as Record<string, unknown>) }))
      : [];
    const otherIds = Array.from(
      new Set(
        rows
          .map((r) => r.other_user_id?.toString())
          .filter((id): id is string => Boolean(id)),
      ),
    );

    if (otherIds.length > 0) {
      const { data: profiles } = await supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'id, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
        )
        .in('id', otherIds);

      const icons = new Map<string, string | null>();
      for (const p of profiles ?? []) {
        const game = (p as { primary_game?: { icon_url?: string } | null })
          .primary_game;
        if (p.id) icons.set(String(p.id), game?.icon_url ?? null);
      }
      for (const row of rows) {
        const oid = row.other_user_id?.toString();
        if (oid) {
          row.other_user_primary_game_icon_url = icons.get(oid) ?? null;
        }
      }
    }

    return NextResponse.json({ ok: true, data: rows });
  }

  if (type === 'messages') {
    const otherUserId = searchParams.get('otherUserId')?.trim();
    if (!otherUserId) {
      return NextResponse.json(
        { error: 'otherUserId is required' },
        { status: 400 },
      );
    }

    const { data, error } = await supabaseAdmin
      .from('directmsgs')
      .select('*')
      .or(
        `and(sender_id.eq.${userId},receiver_id.eq.${otherUserId}),and(sender_id.eq.${otherUserId},receiver_id.eq.${userId})`,
      )
      .order('created_at', { ascending: true });

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load messages', message: error.message },
        { status: 500 },
      );
    }

    const filtered = (data ?? []).filter((m) => {
      if (m.sender_id === userId && m.deleted_for_sender === true) return false;
      if (m.receiver_id === userId && m.deleted_for_receiver === true)
        return false;
      return true;
    });

    return NextResponse.json({ ok: true, data: filtered });
  }

  if (type === 'search_users') {
    const q = (searchParams.get('q') ?? '').trim().replace(/[,%()]/g, ' ');
    const blockedIds = await getBlockedIdsForUser(userId);
    blockedIds.add(userId);

    let query = supabaseAdmin
      .from('sensitive_userdata')
      .select(
        'id, username, name, avatarurl, isonline, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
      );

    if (q) {
      query = query.or(`username.ilike.%${q}%,name.ilike.%${q}%`);
    }

    const { data, error } = await query.limit(20);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to search users', message: error.message },
        { status: 500 },
      );
    }

    const filtered = (data ?? []).filter(
      (u) => u.id && !blockedIds.has(String(u.id)),
    );
    return NextResponse.json({ ok: true, data: filtered });
  }

  if (type === 'online_users') {
    const blockedIds = await getBlockedIdsForUser(userId);
    const [meRes, followingRes] = await Promise.all([
      supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'id, username, name, avatarurl, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
        )
        .eq('id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('followers')
        .select('following_id')
        .eq('follower_id', userId),
    ]);

    const followedIds = Array.from(
      new Set(
        (followingRes.data ?? [])
          .map((r) => r.following_id?.toString())
          .filter(
            (id): id is string => Boolean(id) && !blockedIds.has(id as string),
          ),
      ),
    );

    const result: unknown[] = [];
    if (meRes.data) result.push(meRes.data);

    if (followedIds.length > 0) {
      const { data: online } = await supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'id, username, name, avatarurl, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
        )
        .eq('isonline', true)
        .in('id', followedIds)
        .limit(50);

      for (const u of online ?? []) {
        if (u.id && !blockedIds.has(String(u.id))) {
          result.push(u);
        }
      }
    }

    return NextResponse.json({ ok: true, data: result });
  }

  if (type === 'unread_count') {
    const { count, error } = await supabaseAdmin
      .from('directmsgs')
      .select('id', { count: 'exact', head: true })
      .eq('receiver_id', userId)
      .is('read_at', null);

    if (error) {
      return NextResponse.json({ ok: true, count: 0 });
    }
    return NextResponse.json({ ok: true, count: count ?? 0 });
  }

  if (type === 'reply') {
    const messageId = searchParams.get('messageId')?.trim();
    if (!messageId) {
      return NextResponse.json(
        { error: 'messageId is required' },
        { status: 400 },
      );
    }

    const { data, error } = await supabaseAdmin
      .from('directmsgs')
      .select('*')
      .eq('id', messageId)
      .or(`sender_id.eq.${userId},receiver_id.eq.${userId}`)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load reply message', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? null });
  }

  return NextResponse.json({ error: 'Invalid type' }, { status: 400 });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const body = await readJsonBody<{
    receiverId?: string;
    text?: string | null;
    mediaUrls?: string[] | null;
    giphyUrls?: string[] | null;
    memeSound?: string | null;
    replyToMessageId?: string | null;
  }>(request);

  const receiverId = body.receiverId?.trim();
  if (!receiverId) {
    return NextResponse.json(
      { error: 'receiverId is required' },
      { status: 400 },
    );
  }

  const { data: blockRows } = await supabaseAdmin
    .from('blocked_users')
    .select('id')
    .or(
      `and(blocker_id.eq.${userId},blocked_id.eq.${receiverId}),and(blocker_id.eq.${receiverId},blocked_id.eq.${userId})`,
    )
    .limit(1);

  if ((blockRows?.length ?? 0) > 0) {
    return NextResponse.json(
      {
        error: 'BLOCKED',
        message: 'Cannot send message. User is blocked or has blocked you.',
      },
      { status: 403 },
    );
  }

  const hasText = typeof body.text === 'string' && body.text.length > 0;
  const hasMedia = Array.isArray(body.mediaUrls) && body.mediaUrls.length > 0;
  const hasGiphy = Array.isArray(body.giphyUrls) && body.giphyUrls.length > 0;
  const hasMeme =
    typeof body.memeSound === 'string' && body.memeSound.length > 0;

  if (!hasText && !hasMedia && !hasGiphy && !hasMeme) {
    return NextResponse.json(
      { error: 'Message must contain text or media' },
      { status: 400 },
    );
  }

  const insertPayload: Record<string, unknown> = {
    sender_id: userId,
    receiver_id: receiverId,
    text: body.text ?? null,
    media_urls: body.mediaUrls ?? null,
    giphy_urls: body.giphyUrls ?? null,
    meme_sound: body.memeSound ?? null,
    deleted_for_sender: false,
    deleted_for_receiver: false,
  };
  if (body.replyToMessageId) {
    insertPayload.reply_to_message_id = body.replyToMessageId;
  }

  const { data, error } = await supabaseAdmin
    .from('directmsgs')
    .insert(insertPayload)
    .select()
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to send message', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data });
}

export async function PATCH(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const body = await readJsonBody<{
    action?: string;
    messageId?: string;
    otherUserId?: string;
    forSender?: boolean;
  }>(request);

  const nowIso = new Date().toISOString();

  if (body.action === 'mark_read' && body.messageId) {
    const { error } = await supabaseAdmin
      .from('directmsgs')
      .update({ read_at: nowIso })
      .eq('id', body.messageId)
      .eq('receiver_id', userId);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to mark as read', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'mark_all_read' && body.otherUserId) {
    const { error } = await supabaseAdmin
      .from('directmsgs')
      .update({ read_at: nowIso })
      .eq('sender_id', body.otherUserId)
      .eq('receiver_id', userId)
      .is('read_at', null);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to mark messages as read', message: error.message },
        { status: 500 },
      );
    }

    try {
      await supabaseAdmin
        .from('user_notifications')
        .update({ is_read: true })
        .eq('user_id', userId)
        .eq('type', 'chat')
        .or(
          `data->>sender_id.eq.${body.otherUserId},onclick->>sender_id.eq.${body.otherUserId}`,
        );
    } catch {
      // Non-fatal
    }

    return NextResponse.json({ ok: true });
  }

  if (body.action === 'delete_for_user' && body.messageId) {
    const query = body.forSender !== false
      ? supabaseAdmin
          .from('directmsgs')
          .update({ deleted_for_sender: true })
          .eq('id', body.messageId)
          .eq('sender_id', userId)
      : supabaseAdmin
          .from('directmsgs')
          .update({ deleted_for_receiver: true })
          .eq('id', body.messageId)
          .eq('receiver_id', userId);

    const { error } = await query;
    if (error) {
      return NextResponse.json(
        { error: 'Failed to delete message', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'delete_for_everyone' && body.messageId) {
    const { error } = await supabaseAdmin
      .from('directmsgs')
      .update({ deleted_for_sender: true, deleted_for_receiver: true })
      .eq('id', body.messageId)
      .eq('sender_id', userId);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to delete message for everyone', message: error.message },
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
  const clearPeerId = searchParams.get('clearPeerId')?.trim();
  if (clearPeerId) {
    const { error } = await supabaseAdmin
      .from('directmsgs')
      .delete()
      .eq('sender_id', auth.user.id)
      .or(`receiver_id.eq.${clearPeerId},sender_id.eq.${clearPeerId}`);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to clear chat', message: error.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true });
  }

  const messageId = searchParams.get('messageId')?.trim();
  if (!messageId) {
    return NextResponse.json(
      { error: 'messageId or clearPeerId is required' },
      { status: 400 },
    );
  }

  const { error } = await supabaseAdmin
    .from('directmsgs')
    .delete()
    .eq('id', messageId)
    .eq('sender_id', auth.user.id);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to delete message', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
