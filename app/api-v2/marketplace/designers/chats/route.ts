import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { sendFcmToUsers } from '@/lib/fcm';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ALLOWED_MESSAGE_TYPES = new Set([
  'text',
  'image',
  'audio',
  'qr_payment',
  'protected_design',
]);

function sanitizeMessageForViewer(
  msg: Record<string, unknown>,
  viewerId: string,
): Record<string, unknown> {
  const isViewOnce = msg.is_view_once === true;
  const isProtected = msg.message_type === 'protected_design';
  const isSender = String(msg.sender_id ?? '') === viewerId;
  const alreadyViewed = msg.viewed_by_recipient_at != null;

  // Server-side enforcement: once a client has viewed a view-once protected design,
  // never return the media URLs to the recipient again.
  if (isProtected && isViewOnce && !isSender && alreadyViewed) {
    return {
      ...msg,
      media_urls: [],
      is_expired_view_once: true,
    };
  }
  return msg;
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const chatId = searchParams.get('chatId')?.trim();

  if (chatId) {
    const { data: chat, error: chatErr } = await supabaseAdmin
      .from('designer_chats')
      .select('*')
      .eq('id', chatId)
      .maybeSingle();

    if (chatErr || !chat) {
      return NextResponse.json({ error: 'Chat not found.' }, { status: 404 });
    }
    if (
      chat.designer_user_id !== auth.user.id &&
      chat.client_user_id !== auth.user.id
    ) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { data: messages, error: msgErr } = await supabaseAdmin
      .from('designer_chat_messages')
      .select('*')
      .eq('chat_id', chatId)
      .order('created_at', { ascending: true })
      .limit(200);

    if (msgErr) {
      return NextResponse.json(
        { error: 'Failed to load messages', message: msgErr.message },
        { status: 500 },
      );
    }

    // Mark incoming messages as read when opening a chat (safe if read_at migration not yet run).
    try {
      await supabaseAdmin
        .from('designer_chat_messages')
        .update({ read_at: new Date().toISOString() })
        .eq('chat_id', chatId)
        .neq('sender_id', auth.user.id)
        .is('read_at', null);
    } catch {
      // Ignore if read_at column is not migrated yet.
    }

    const safeMessages = ((messages ?? []) as Array<Record<string, unknown>>).map(
      (m) => sanitizeMessageForViewer(m, auth.user.id),
    );

    return NextResponse.json({
      ok: true,
      data: { chat, messages: safeMessages },
    });
  }

  // List all designer chats involving this user (as client or as designer).
  const { data: chats, error } = await supabaseAdmin
    .from('designer_chats')
    .select('*')
    .or(
      `client_user_id.eq.${auth.user.id},designer_user_id.eq.${auth.user.id}`,
    )
    .order('last_message_at', { ascending: false })
    .limit(50);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load designer chats', message: error.message },
      { status: 500 },
    );
  }

  const chatRows = (chats ?? []) as Array<Record<string, unknown>>;
  const designerIds = Array.from(
    new Set(chatRows.map((c) => String(c.designer_id ?? '')).filter(Boolean)),
  );
  const clientIds = Array.from(
    new Set(chatRows.map((c) => String(c.client_user_id ?? '')).filter(Boolean)),
  );

  const [designersRes, clientsRes] = await Promise.all([
    designerIds.length > 0
      ? supabaseAdmin
          .from('designers')
          .select('id, designer_name, avatar_url, is_verified, user_id')
          .in('id', designerIds)
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
    clientIds.length > 0
      ? supabaseAdmin
          .from('sensitive_userdata')
          .select('id, name, username, avatarurl')
          .in('id', clientIds)
      : Promise.resolve({ data: [] as Array<Record<string, unknown>> }),
  ]);

  const designerMap = new Map<string, Record<string, unknown>>();
  for (const d of (designersRes.data ?? []) as Array<Record<string, unknown>>) {
    designerMap.set(String(d.id), d);
  }
  const clientMap = new Map<string, Record<string, unknown>>();
  for (const u of (clientsRes.data ?? []) as Array<Record<string, unknown>>) {
    clientMap.set(String(u.id), u);
  }

  // Compute unseen counts per chat (gracefully returns 0 if read_at column not yet migrated).
  const unreadCounts = new Map<string, number>();
  const chatIds = chatRows.map((c) => String(c.id ?? '')).filter(Boolean);
  if (chatIds.length > 0) {
    try {
      const { data: unreadRows, error: unreadErr } = await supabaseAdmin
        .from('designer_chat_messages')
        .select('chat_id')
        .in('chat_id', chatIds)
        .neq('sender_id', auth.user.id)
        .is('read_at', null);
      if (!unreadErr && unreadRows) {
        for (const row of unreadRows) {
          const cid = String(row.chat_id ?? '');
          if (cid) unreadCounts.set(cid, (unreadCounts.get(cid) ?? 0) + 1);
        }
      }
    } catch {
      // Ignore if read_at column is not migrated yet.
    }
  }

  let totalUnread = 0;
  const hydrated = chatRows.map((c) => {
    const unread = unreadCounts.get(String(c.id ?? '')) ?? 0;
    totalUnread += unread;
    return {
      ...c,
      unread_count: unread,
      designer: designerMap.get(String(c.designer_id ?? '')) ?? null,
      client: clientMap.get(String(c.client_user_id ?? '')) ?? null,
    };
  });

  return NextResponse.json({ ok: true, data: hydrated, totalUnread });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    designerId?: string;
    productId?: string;
    chatId?: string;
    messageType?: string;
    text?: string;
    mediaUrls?: string[];
    metadata?: Record<string, unknown>;
    isViewOnce?: boolean;
  }>(request);

  if (body.action === 'start_chat') {
    const designerId = body.designerId?.trim();
    if (!designerId) {
      return NextResponse.json(
        { error: 'designerId is required.' },
        { status: 400 },
      );
    }

    const { data: designer, error: dErr } = await supabaseAdmin
      .from('designers')
      .select('id, designer_name, avatar_url, is_verified, user_id')
      .eq('id', designerId)
      .maybeSingle();

    if (dErr || !designer) {
      return NextResponse.json(
        { error: 'Designer not found.' },
        { status: 404 },
      );
    }

    const designerUserId = designer.user_id ? String(designer.user_id) : '';
    if (!designerUserId) {
      return NextResponse.json(
        {
          error:
            'This designer has not linked a Glenn account yet. Use their external contact links.',
        },
        { status: 400 },
      );
    }

    if (designerUserId === auth.user.id) {
      return NextResponse.json(
        { error: 'You cannot start a client chat with yourself.' },
        { status: 400 },
      );
    }

    const { data: existing } = await supabaseAdmin
      .from('designer_chats')
      .select('*')
      .eq('designer_id', designerId)
      .eq('client_user_id', auth.user.id)
      .maybeSingle();

    if (existing) {
      return NextResponse.json({
        ok: true,
        data: { ...existing, designer },
      });
    }

    const { data: created, error: cErr } = await supabaseAdmin
      .from('designer_chats')
      .insert({
        designer_id: designerId,
        designer_user_id: designerUserId,
        client_user_id: auth.user.id,
        product_id: body.productId?.trim() || null,
        status: 'active',
        last_message_preview: 'Started a design request',
        last_message_at: new Date().toISOString(),
      })
      .select()
      .single();

    if (cErr) {
      return NextResponse.json(
        { error: 'Failed to create designer chat', message: cErr.message },
        { status: 500 },
      );
    }

    return NextResponse.json({ ok: true, data: { ...created, designer } });
  }

  if (body.action === 'send_message') {
    const chatId = body.chatId?.trim();
    const messageType = (body.messageType ?? 'text').trim();
    if (!chatId || !ALLOWED_MESSAGE_TYPES.has(messageType)) {
      return NextResponse.json(
        { error: 'Valid chatId and messageType are required.' },
        { status: 400 },
      );
    }

    const { data: chat, error: chatErr } = await supabaseAdmin
      .from('designer_chats')
      .select('*')
      .eq('id', chatId)
      .maybeSingle();

    if (chatErr || !chat) {
      return NextResponse.json({ error: 'Chat not found.' }, { status: 404 });
    }

    const isDesignerSender = chat.designer_user_id === auth.user.id;
    const isClientSender = chat.client_user_id === auth.user.id;
    if (!isDesignerSender && !isClientSender) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Only the linked designer can send Payment QRs or Protected Watermarked Design Files.
    if (
      (messageType === 'qr_payment' || messageType === 'protected_design') &&
      !isDesignerSender
    ) {
      return NextResponse.json(
        { error: 'Only the GFX artist can send payment QRs or protected designs.' },
        { status: 403 },
      );
    }

    const mediaUrls = Array.isArray(body.mediaUrls)
      ? body.mediaUrls.map((u) => String(u ?? '').trim()).filter(Boolean)
      : [];
    const text = body.text?.trim() || null;
    const metadata =
      body.metadata && typeof body.metadata === 'object' ? body.metadata : {};
    const isViewOnce =
      messageType === 'protected_design' && body.isViewOnce === true;

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from('designer_chat_messages')
      .insert({
        chat_id: chatId,
        sender_id: auth.user.id,
        message_type: messageType,
        text,
        media_urls: mediaUrls,
        metadata,
        is_view_once: isViewOnce,
      })
      .select()
      .single();

    if (insErr) {
      return NextResponse.json(
        { error: 'Failed to send message', message: insErr.message },
        { status: 500 },
      );
    }

    const preview =
      messageType === 'qr_payment'
        ? 'Sent a UPI payment QR'
        : messageType === 'protected_design'
          ? isViewOnce
            ? 'Sent a view-once protected design'
            : 'Sent a protected design'
          : messageType === 'audio'
            ? 'Voice message'
            : messageType === 'image'
              ? 'Photo'
              : text ?? '';

    await supabaseAdmin
      .from('designer_chats')
      .update({
        last_message_preview: preview.slice(0, 120),
        last_message_at: new Date().toISOString(),
      })
      .eq('id', chatId);

    // Send FCM push notification to the recipient (non-blocking / non-fatal).
    const recipientUserId = isDesignerSender
      ? String(chat.client_user_id)
      : String(chat.designer_user_id);
    if (recipientUserId && recipientUserId !== auth.user.id) {
      try {
        const [{ data: designerRow }, { data: clientRow }] = await Promise.all([
          supabaseAdmin
            .from('designers')
            .select('designer_name, avatar_url, is_verified')
            .eq('id', String(chat.designer_id))
            .maybeSingle(),
          supabaseAdmin
            .from('sensitive_userdata')
            .select('name, username, avatarurl')
            .eq('id', String(chat.client_user_id))
            .maybeSingle(),
        ]);

        const designerName = String(designerRow?.designer_name ?? 'GFX Artist');
        const designerAvatarUrl = designerRow?.avatar_url
          ? String(designerRow.avatar_url)
          : '';
        const designerVerified = designerRow?.is_verified === true;
        const clientName = String(
          (clientRow?.name && String(clientRow.name).trim()) ||
            clientRow?.username ||
            'Client',
        );
        const clientAvatarUrl = clientRow?.avatarurl
          ? String(clientRow.avatarurl)
          : '';

        const senderDisplayName = isDesignerSender ? designerName : clientName;
        const senderAvatarUrl = isDesignerSender
          ? designerAvatarUrl
          : clientAvatarUrl;
        const amountRaw = (metadata as Record<string, unknown>)?.amount_inr;
        const notifBody =
          messageType === 'qr_payment'
            ? amountRaw != null && String(amountRaw).trim().length > 0
              ? `Sent a UPI payment QR · ₹${amountRaw}`
              : 'Sent a UPI payment QR'
            : messageType === 'protected_design'
              ? isViewOnce
                ? 'Sent a view-once protected design'
                : 'Sent a protected design proof'
              : messageType === 'audio'
                ? 'Voice message'
                : messageType === 'image'
                  ? 'Sent a photo'
                  : (text ?? 'New message').slice(0, 140);

        await sendFcmToUsers(supabaseAdmin, [recipientUserId], {
          title: senderDisplayName,
          body: notifBody,
          data: {
            screen: 'designer_chat',
            notification_type: 'designer_chat_message',
            chat_id: chatId,
            designer_id: String(chat.designer_id),
            designer_user_id: String(chat.designer_user_id),
            client_user_id: String(chat.client_user_id),
            designer_name: designerName,
            designer_avatar_url: designerAvatarUrl,
            designer_verified: designerVerified ? 'true' : 'false',
            client_name: clientName,
            client_avatar_url: clientAvatarUrl,
            sender_id: auth.user.id,
            sender_name: senderDisplayName,
            sender_avatarurl: senderAvatarUrl,
          },
          priority: 'high',
        });
      } catch (notifErr) {
        console.warn('[designer_chats] FCM push failed:', notifErr);
      }
    }

    return NextResponse.json({ ok: true, data: inserted });
  }

  return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
}

export async function PATCH(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    messageId?: string;
    chatId?: string;
  }>(request);

  if (body.action === 'mark_read') {
    const chatId = body.chatId?.trim();
    if (!chatId) {
      return NextResponse.json(
        { error: 'chatId is required.' },
        { status: 400 },
      );
    }

    const { data: chat } = await supabaseAdmin
      .from('designer_chats')
      .select('designer_user_id, client_user_id')
      .eq('id', chatId)
      .maybeSingle();

    if (
      !chat ||
      (chat.designer_user_id !== auth.user.id &&
        chat.client_user_id !== auth.user.id)
    ) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    try {
      await supabaseAdmin
        .from('designer_chat_messages')
        .update({ read_at: new Date().toISOString() })
        .eq('chat_id', chatId)
        .neq('sender_id', auth.user.id)
        .is('read_at', null);
    } catch {
      // Ignore if read_at column is not migrated yet.
    }

    return NextResponse.json({ ok: true });
  }

  if (body.action === 'mark_viewed') {
    const messageId = body.messageId?.trim();
    if (!messageId) {
      return NextResponse.json(
        { error: 'messageId is required.' },
        { status: 400 },
      );
    }

    const { data: msg, error: msgErr } = await supabaseAdmin
      .from('designer_chat_messages')
      .select('*')
      .eq('id', messageId)
      .maybeSingle();

    if (msgErr || !msg) {
      return NextResponse.json({ error: 'Message not found.' }, { status: 404 });
    }

    const { data: chat } = await supabaseAdmin
      .from('designer_chats')
      .select('designer_user_id, client_user_id')
      .eq('id', msg.chat_id)
      .maybeSingle();

    if (
      !chat ||
      (chat.designer_user_id !== auth.user.id &&
        chat.client_user_id !== auth.user.id)
    ) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const isSender = String(msg.sender_id) === auth.user.id;
    if (isSender) {
      return NextResponse.json({
        ok: true,
        data: {
          mediaUrls: msg.media_urls ?? [],
          alreadyViewed: false,
        },
      });
    }

    if (msg.is_view_once === true && msg.viewed_by_recipient_at != null) {
      return NextResponse.json(
        {
          ok: false,
          alreadyViewed: true,
          error: 'This view-once design has already been opened.',
        },
        { status: 410 },
      );
    }

    if (msg.viewed_by_recipient_at == null) {
      await supabaseAdmin
        .from('designer_chat_messages')
        .update({ viewed_by_recipient_at: new Date().toISOString() })
        .eq('id', messageId);
    }

    return NextResponse.json({
      ok: true,
      data: {
        mediaUrls: msg.media_urls ?? [],
        alreadyViewed: false,
      },
    });
  }

  return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
}
