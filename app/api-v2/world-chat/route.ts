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

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const rawLimit = Number(searchParams.get('limit') ?? '25');
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 100)
    : 25;
  const before = searchParams.get('before')?.trim();
  const gameId = searchParams.get('gameId')?.trim();

  let query = supabaseAdmin.from('world_chat_messages').select('*');
  query = gameId ? query.eq('game_id', gameId) : query.is('game_id', null);
  if (before) {
    query = query.lt('created_at', before);
  }

  const { data: rawMessages, error } = await query
    .order('created_at', { ascending: false })
    .limit(limit);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load world chat', message: error.message },
      { status: 500 },
    );
  }

  const messages = [...(rawMessages ?? [])].reverse();
  const userIds = Array.from(
    new Set(
      messages
        .map((m) => m.user_id?.toString())
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const usersById: Record<string, unknown> = {};
  if (userIds.length > 0) {
    const { data: users } = await supabaseAdmin
      .from('sensitive_userdata')
      .select(
        'id, username, name, avatarurl, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
      )
      .in('id', userIds);

    for (const u of users ?? []) {
      if (u.id) usersById[u.id.toString()] = u;
    }
  }

  return NextResponse.json({
    ok: true,
    data: {
      messages,
      usersById,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    text?: string;
    gameId?: string | null;
    gifUrl?: string;
    gifWidth?: number;
    gifHeight?: number;
  }>(request);

  if (body.action === 'mark_read') {
    const gameId = body.gameId?.trim() || null;
    try {
      const token = extractBearerToken(request);
      const client = token ? createUserSupabaseClient(token) : supabaseAdmin;
      if (gameId) {
        await client.rpc('mark_game_world_chat_read', {
          p_game_id: gameId,
        });
      } else {
        await client.rpc('mark_world_chat_read');
      }
    } catch {
      // Non-fatal
    }
    return NextResponse.json({ ok: true });
  }

  const gameId = body.gameId?.trim() || null;

  if (body.gifUrl) {
    const { error } = await supabaseAdmin.from('world_chat_messages').insert({
      user_id: auth.user.id,
      gif_url: body.gifUrl,
      gif_width: body.gifWidth ?? 240,
      gif_height: body.gifHeight ?? 180,
      content_type: 'gif',
      game_id: gameId,
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to send GIF', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  const trimmed = (body.text ?? '').trim();
  if (!trimmed) {
    return NextResponse.json({ error: 'Message text required' }, { status: 400 });
  }

  const { error } = await supabaseAdmin.from('world_chat_messages').insert({
    user_id: auth.user.id,
    text: trimmed.length > 500 ? trimmed.substring(0, 500) : trimmed,
    content_type: 'text',
    game_id: gameId,
  });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to send message', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
