import { NextRequest, NextResponse } from 'next/server';

import { guardApiV2Request } from '@/lib/api-v2-guards';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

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

/**
 * GET /api-v3/home
 *
 * Consolidated single-roundtrip endpoint for Home shell + Home feed meta.
 * Replaces separate /api-v2/users/me, /api-v2/wallet, and /api-v2/home calls.
 * /api-v2 stays completely untouched so old apps never break.
 */
export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;

  const userId = guard.user.id;

  try {
    const [userRes, walletRes, unreadRes, sharedAnn] = await Promise.all([
      supabaseAdmin
        .from('sensitive_userdata')
        .select(
          '*, primary_game:games!sensitive_userdata_primary_game_id_fkey(id, name, slug, icon_url)',
        )
        .eq('id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('wallets')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('user_notifications')
        .select('id, type')
        .eq('user_id', userId)
        .eq('is_read', false),
      serverCache.getOrSetStale('home:announcements_v1', 60_000, 10 * 60_000, async () => {
        const [annRes, imgAnnRes] = await Promise.all([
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
        return {
          announcements: annRes.error ? [] : (annRes.data ?? []),
          imageAnnouncements: imgAnnRes.error ? [] : (imgAnnRes.data ?? []),
        };
      }),
    ]);

    if (userRes.error) {
      return NextResponse.json(
        { error: 'Failed to load home user', message: userRes.error.message },
        { status: 500 },
      );
    }

    const unreadCount = unreadRes.error
      ? 0
      : (unreadRes.data ?? []).filter(
          (row) => !isMessageNotificationType(String(row.type ?? '')),
        ).length;

    return NextResponse.json(
      {
        ok: true,
        apiVersion: 'v3',
        data: {
          userData: userRes.data ?? null,
          wallet: walletRes.error ? null : (walletRes.data ?? null),
          unreadCount,
          announcements: sharedAnn.announcements,
          imageAnnouncements: sharedAnn.imageAnnouncements,
        },
      },
      {
        headers: {
          'Cache-Control': 'private, max-age=10, stale-while-revalidate=20',
        },
      },
    );
  } catch (err) {
    console.error('[api-v3/home] GET error:', err);
    return NextResponse.json(
      {
        error: 'Failed to load home bundle',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
