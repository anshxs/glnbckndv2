import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    messageIds?: string[];
    messageId?: string;
    emoji?: string;
  }>(request);

  if (body.action === 'list') {
    const ids = Array.isArray(body.messageIds)
      ? body.messageIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    if (ids.length === 0) {
      return NextResponse.json({ ok: true, data: [] });
    }
    const { data, error } = await supabaseAdmin
      .from('directmsg_reactions')
      .select('message_id, user_id, emoji')
      .in('message_id', ids);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load reactions', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  if (body.action === 'delete' && body.messageId) {
    const { error } = await supabaseAdmin
      .from('directmsg_reactions')
      .delete()
      .eq('message_id', body.messageId)
      .eq('user_id', auth.user.id);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to remove reaction', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'upsert' && body.messageId && body.emoji) {
    const { error } = await supabaseAdmin.from('directmsg_reactions').upsert(
      {
        message_id: body.messageId,
        user_id: auth.user.id,
        emoji: body.emoji,
      },
      { onConflict: 'message_id,user_id' },
    );
    if (error) {
      return NextResponse.json(
        { error: 'Failed to save reaction', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}
