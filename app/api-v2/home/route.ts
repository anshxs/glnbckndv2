import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import {
  createUserSupabaseClient,
  extractBearerToken,
  supabaseAdmin,
} from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const EXCLUDED_MESSAGE_TYPES = new Set([
  'chat',
  'message_received',
  'message_reaction',
  'message_reply',
  'group_message',
  'group_chat',
  'direct_message',
  'message',
]);

function isMessageNotificationType(type: string): boolean {
  const lower = type.toLowerCase();
  return (
    EXCLUDED_MESSAGE_TYPES.has(lower) ||
    lower.startsWith('message') ||
    lower.startsWith('chat')
  );
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const unreadOnly = searchParams.get('unreadOnly') === 'true';

  if (unreadOnly) {
    const { data, error } = await supabaseAdmin
      .from('user_notifications')
      .select('id, type')
      .eq('user_id', auth.user.id)
      .eq('is_read', false);

    if (error) {
      return NextResponse.json({ ok: true, unreadCount: 0 });
    }

    const unreadCount = (data ?? []).filter(
      (row) => !isMessageNotificationType(String(row.type ?? '')),
    ).length;

    return NextResponse.json({ ok: true, unreadCount });
  }

  const [unreadRes, annRes, imgAnnRes] = await Promise.all([
    supabaseAdmin
      .from('user_notifications')
      .select('id, type')
      .eq('user_id', auth.user.id)
      .eq('is_read', false),
    supabaseAdmin
      .from('announcements')
      .select('id, message, onclick, created_at')
      .eq('display', true)
      .order('created_at', { ascending: false })
      .limit(10),
    supabaseAdmin
      .from('announcements_with_image')
      .select('id, message, image_url, onclick, created_at')
      .eq('display', true)
      .order('created_at', { ascending: false })
      .limit(10),
  ]);

  if (annRes.error || imgAnnRes.error) {
    const err = annRes.error ?? imgAnnRes.error;
    return NextResponse.json(
      { error: 'Failed to load home feed', message: err?.message },
      { status: 500 },
    );
  }

  const unreadCount = (unreadRes.data ?? []).filter(
    (row) => !isMessageNotificationType(String(row.type ?? '')),
  ).length;

  return NextResponse.json({
    ok: true,
    data: {
      unreadCount,
      announcements: annRes.data ?? [],
      imageAnnouncements: imgAnnRes.data ?? [],
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const token = extractBearerToken(request);
  const client = token ? createUserSupabaseClient(token) : supabaseAdmin;

  try {
    await client.rpc('mark_user_notifications_read', {
      p_user_id: auth.user.id,
    });
  } catch {
    await supabaseAdmin
      .from('user_notifications')
      .update({ is_read: true })
      .eq('user_id', auth.user.id)
      .eq('is_read', false);
  }

  return NextResponse.json({ ok: true });
}
