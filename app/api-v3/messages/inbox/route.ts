import { NextRequest, NextResponse } from 'next/server';

import { guardApiV2Request } from '@/lib/api-v2-guards';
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

/**
 * GET /api-v3/messages/inbox
 *
 * Consolidated single-roundtrip endpoint for Messages screen sidebar & inbox meta.
 * Replaces separate calls to:
 *   group-chat?type=groups, group-chat?type=sidebar_counts, group-chat?type=games,
 *   messages?type=unread_count, and messages?type=online_users.
 * /api-v2 stays completely untouched so old apps never break.
 */
export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;

  const token = extractBearerToken(request);
  if (!token) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const userId = guard.user.id;
  const userClient = createUserSupabaseClient(token);

  try {
    const [
      groupsRes,
      memberRowsRes,
      sidebarRes,
      dmUnreadRes,
      profileRes,
      blockedIds,
      followingRes,
    ] = await Promise.all([
      userClient.rpc('get_my_chat_groups'),
      supabaseAdmin
        .from('chat_group_members')
        .select('group_id, role')
        .eq('user_id', userId)
        .eq('status', 'active'),
      userClient.rpc('get_message_sidebar_counts'),
      supabaseAdmin
        .from('directmsgs')
        .select('id', { count: 'exact', head: true })
        .eq('receiver_id', userId)
        .is('read_at', null),
      supabaseAdmin
        .from('sensitive_userdata')
        .select(
          'id, username, name, avatarurl, rank, is_bluetick, is_redtick, selected_game_ids, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
        )
        .eq('id', userId)
        .maybeSingle(),
      getBlockedIdsForUser(userId),
      supabaseAdmin
        .from('followers')
        .select('following_id')
        .eq('follower_id', userId),
    ]);

    const rolesMap: Record<string, string> = {};
    if (!memberRowsRes.error) {
      for (const row of memberRowsRes.data ?? []) {
        if (row.group_id && row.role) {
          rolesMap[String(row.group_id)] = String(row.role);
        }
      }
    }

    const sidebarCounts =
      !sidebarRes.error && sidebarRes.data && typeof sidebarRes.data === 'object'
        ? sidebarRes.data
        : { world: 0, requests: 0, groups: {} };

    // Selected chat games & online followed users in parallel
    const selectedIds = Array.isArray(profileRes.data?.selected_game_ids)
      ? profileRes.data.selected_game_ids.map((id) => String(id)).filter(Boolean)
      : [];

    const followedIds = Array.from(
      new Set(
        (followingRes.data ?? [])
          .map((r) => (r.following_id ? String(r.following_id) : null))
          .filter((id): id is string => typeof id === 'string' && id.length > 0)
          .filter((id) => !blockedIds.has(id)),
      ),
    );

    const [gamesRes, onlineRes, designerChatsRes] = await Promise.all([
      selectedIds.length > 0
        ? supabaseAdmin
            .from('games')
            .select('id, slug, name, icon_url')
            .in('id', selectedIds)
            .order('priority')
        : Promise.resolve({ data: [] as Array<Record<string, unknown>>, error: null }),
      followedIds.length > 0
        ? supabaseAdmin
            .from('sensitive_userdata')
            .select(
              'id, username, name, avatarurl, rank, is_bluetick, is_redtick, primary_game:games!sensitive_userdata_primary_game_id_fkey(icon_url)',
            )
            .eq('isonline', true)
            .in('id', followedIds)
            .limit(50)
        : Promise.resolve({ data: [] as Array<Record<string, unknown>>, error: null }),
      supabaseAdmin
        .from('designer_chats')
        .select('id')
        .or(`client_user_id.eq.${userId},designer_user_id.eq.${userId}`)
        .limit(50),
    ]);

    let designerUnreadCount = 0;
    const designerChatIds = !designerChatsRes.error
      ? (designerChatsRes.data ?? []).map((r) => String(r.id ?? '')).filter(Boolean)
      : [];
    if (designerChatIds.length > 0) {
      try {
        const { count, error: dcErr } = await supabaseAdmin
          .from('designer_chat_messages')
          .select('id', { count: 'exact', head: true })
          .in('chat_id', designerChatIds)
          .neq('sender_id', userId)
          .is('read_at', null);
        if (!dcErr && typeof count === 'number') {
          designerUnreadCount = count;
        }
      } catch {
        // Ignore if read_at column is not migrated yet.
      }
    }

    const onlineUsers: Record<string, unknown>[] = [];
    if (profileRes.data) {
      const meRow = { ...(profileRes.data as Record<string, unknown>) };
      delete meRow.selected_game_ids;
      onlineUsers.push(meRow);
    }
    if (!onlineRes.error) {
      for (const u of onlineRes.data ?? []) {
        const row = u as Record<string, unknown>;
        if (row.id && !blockedIds.has(String(row.id))) {
          onlineUsers.push(row);
        }
      }
    }

    const { searchParams } = new URL(request.url);
    const rawGroupsLimit = searchParams.get('groupsLimit')?.trim() ?? '';
    const rawGroupsOffset = searchParams.get('groupsOffset')?.trim() ?? '';
    const hasGroupsOffset = rawGroupsOffset.length > 0;
    const parsedGroupsOffset = hasGroupsOffset
      ? Math.max(0, Math.trunc(Number(rawGroupsOffset) || 0))
      : null;
    const parsedGroupsLimit =
      rawGroupsLimit.length > 0 ? Math.trunc(Number(rawGroupsLimit) || 0) : null;
    const effectiveGroupsLimit = hasGroupsOffset
      ? parsedGroupsLimit && parsedGroupsLimit > 0
        ? parsedGroupsLimit
        : null
      : Math.min(
          Math.max(
            parsedGroupsLimit && parsedGroupsLimit > 0 ? parsedGroupsLimit : 50,
            1,
          ),
          100,
        );
    const allGroups = groupsRes.error || !Array.isArray(groupsRes.data)
      ? []
      : (groupsRes.data as Array<Record<string, unknown>>);
    const gStart = parsedGroupsOffset ?? 0;
    const pagedGroups =
      effectiveGroupsLimit !== null
        ? allGroups.slice(gStart, gStart + effectiveGroupsLimit)
        : allGroups.slice(gStart);

    return NextResponse.json(
      {
        ok: true,
        apiVersion: 'v3',
        data: {
          groups: pagedGroups,
          groupsHasMore:
            effectiveGroupsLimit !== null
              ? gStart + effectiveGroupsLimit < allGroups.length
              : false,
          rolesMap,
          sidebarCounts,
          dmUnreadCount: dmUnreadRes.error ? 0 : (dmUnreadRes.count ?? 0),
          designerUnreadCount,
          games: gamesRes.error ? [] : (gamesRes.data ?? []),
          onlineUsers,
        },
      },
      {
        headers: {
          'Cache-Control': 'private, no-store',
        },
      },
    );
  } catch (err) {
    console.error('[api-v3/messages/inbox] GET error:', err);
    return NextResponse.json(
      {
        error: 'Failed to load messages inbox bundle',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
