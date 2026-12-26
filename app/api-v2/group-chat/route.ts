import { after, NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { sendFcmToUsers } from '@/lib/fcm';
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

  const token = extractBearerToken(request);
  if (!token) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const userClient = createUserSupabaseClient(token);

  const { searchParams } = new URL(request.url);
  const type = searchParams.get('type')?.trim() || 'groups';
  const groupId = searchParams.get('groupId')?.trim();

  if (type === 'invites') {
    const { data, error } = await userClient.rpc('get_my_chat_group_invites');
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load invites', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  if (type === 'messages' && groupId) {
    const { data: messages, error } = await userClient.rpc(
      'get_chat_group_messages',
      { p_group_id: groupId },
    );
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load messages', message: error.message },
        { status: 500 },
      );
    }

    const msgList = Array.isArray(messages) ? messages : [];
    const userIds = Array.from(
      new Set(
        msgList
          .map((m) => (m as Record<string, unknown>).user_id?.toString())
          .filter((id): id is string => Boolean(id)),
      ),
    );

    const usersById: Record<string, unknown> = {};
    if (userIds.length > 0) {
      const { data: users } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl, is_bluetick, is_redtick')
        .in('id', userIds);
      for (const u of users ?? []) {
        if (u.id) usersById[u.id.toString()] = u;
      }
    }

    return NextResponse.json({
      ok: true,
      data: { messages: msgList, usersById },
    });
  }

  if (type === 'sidebar_counts') {
    const { data, error } = await userClient.rpc('get_message_sidebar_counts');
    if (error) {
      return NextResponse.json({
        ok: true,
        data: { world: 0, requests: 0, groups: {} },
      });
    }
    return NextResponse.json({ ok: true, data: data ?? {} });
  }

  if (type === 'games') {
    const { data: profile } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('selected_game_ids')
      .eq('id', auth.user.id)
      .maybeSingle();

    const ids = Array.isArray(profile?.selected_game_ids)
      ? profile.selected_game_ids.map((id) => String(id)).filter(Boolean)
      : [];

    if (ids.length === 0) {
      return NextResponse.json({ ok: true, data: [] });
    }

    const { data: games, error } = await supabaseAdmin
      .from('games')
      .select('id, slug, name, icon_url')
      .in('id', ids)
      .order('priority');

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load chat games', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: games ?? [] });
  }

  if (type === 'reactions' && groupId) {
    const { data, error } = await supabaseAdmin
      .from('chat_group_message_reactions')
      .select('message_id, user_id, emoji')
      .eq('group_id', groupId);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load group reactions', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  if (type === 'invite_preview') {
    const code = searchParams.get('code')?.trim();
    if (!code) {
      return NextResponse.json({ error: 'code is required' }, { status: 400 });
    }
    const isUuid =
      /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(
        code,
      );

    let { data: groupRow } = await supabaseAdmin
      .from('chat_groups')
      .select('*')
      .eq('invite_code', code)
      .maybeSingle();

    if (!groupRow && isUuid) {
      const res = await supabaseAdmin
        .from('chat_groups')
        .select('*')
        .eq('id', code)
        .maybeSingle();
      groupRow = res.data;
    }

    if (!groupRow) {
      const res = await supabaseAdmin
        .from('chat_groups')
        .select('*')
        .ilike('invite_code', code)
        .maybeSingle();
      groupRow = res.data;
    }

    if (!groupRow) {
      return NextResponse.json({ ok: true, data: null });
    }

    const [countRes, joinedRes] = await Promise.all([
      supabaseAdmin
        .from('chat_group_members')
        .select('user_id', { count: 'exact', head: true })
        .eq('group_id', groupRow.id),
      supabaseAdmin
        .from('chat_group_members')
        .select('user_id')
        .eq('group_id', groupRow.id)
        .eq('user_id', auth.user.id)
        .maybeSingle(),
    ]);

    return NextResponse.json({
      ok: true,
      data: {
        group: groupRow,
        memberCount: countRes.count ?? 0,
        isJoined: joinedRes.data != null || groupRow.owner_id === auth.user.id,
      },
    });
  }

  // Default: groups + active roles
  const [groupsRes, memberRowsRes] = await Promise.all([
    userClient.rpc('get_my_chat_groups'),
    supabaseAdmin
      .from('chat_group_members')
      .select('group_id, role')
      .eq('user_id', auth.user.id)
      .eq('status', 'active'),
  ]);

  if (groupsRes.error) {
    return NextResponse.json(
      { error: 'Failed to load groups', message: groupsRes.error.message },
      { status: 500 },
    );
  }

  const rolesMap: Record<string, string> = {};
  for (const row of memberRowsRes.data ?? []) {
    if (row.group_id && row.role) {
      rolesMap[row.group_id.toString()] = row.role.toString();
    }
  }

  return NextResponse.json({
    ok: true,
    data: {
      groups: groupsRes.data ?? [],
      rolesMap,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const token = extractBearerToken(request);
  if (!token) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const userClient = createUserSupabaseClient(token);

  const body = await readJsonBody<{
    action?: string;
    inviteId?: string;
    accept?: boolean;
    groupId?: string;
    code?: string;
    messageId?: string;
    emoji?: string;
    remove?: boolean;
    text?: string;
  }>(request);

  if (body.action === 'join_by_code' && body.code) {
    try {
      const { error } = await userClient.rpc('join_chat_group_by_code', {
        p_invite_code: body.code,
      });
      if (!error) {
        return NextResponse.json({ ok: true });
      }
    } catch {
      // Fallback to direct insert via service_role if RPC unavailable
    }

    if (body.groupId && !body.groupId.startsWith('fallback_')) {
      const { error } = await supabaseAdmin
        .from('chat_group_members')
        .upsert({
          group_id: body.groupId,
          user_id: auth.user.id,
          role: 'member',
          status: 'active',
        });
      if (error) {
        return NextResponse.json(
          { error: 'Failed to join group', message: error.message },
          { status: 500 },
        );
      }
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'react' && body.groupId && body.messageId) {
    if (body.remove) {
      const { error } = await supabaseAdmin
        .from('chat_group_message_reactions')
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

    if (!body.emoji) {
      return NextResponse.json({ error: 'emoji is required' }, { status: 400 });
    }

    const { error } = await supabaseAdmin
      .from('chat_group_message_reactions')
      .upsert(
        {
          message_id: body.messageId,
          group_id: body.groupId,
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

  if (body.action === 'respond_invite' && body.inviteId) {
    const { error } = await userClient.rpc('respond_chat_group_invite', {
      p_invite_id: body.inviteId,
      p_accept: body.accept === true,
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to respond to invite', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'leave_group' && body.groupId) {
    const { error } = await userClient.rpc('leave_chat_group', {
      p_group_id: body.groupId,
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to leave group', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'notify_mentions' && body.groupId && body.text) {
    const groupId = String(body.groupId).trim();
    const rawText = String(body.text).trim();
    const mentionRegex = /(?:^|[\s(\[])@([a-zA-Z0-9._]{2,32})/g;
    const handles = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = mentionRegex.exec(rawText)) !== null) {
      const h = (match[1] || '').trim().toLowerCase();
      if (h && h !== 'me') handles.add(h);
    }
    if (handles.size === 0) {
      return NextResponse.json({ ok: true, notified: 0 });
    }

    // Verify caller belongs to this group and fetch group name + sender name
    const [groupRes, membersRes, senderRes] = await Promise.all([
      supabaseAdmin
        .from('chat_groups')
        .select('id, name, owner_id')
        .eq('id', groupId)
        .maybeSingle(),
      supabaseAdmin
        .from('chat_group_members')
        .select('user_id')
        .eq('group_id', groupId),
      supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username')
        .eq('id', auth.user.id)
        .maybeSingle(),
    ]);

    const group = groupRes.data;
    if (!group) {
      return NextResponse.json({ error: 'Group not found' }, { status: 404 });
    }

    const memberIdSet = new Set<string>();
    if (group.owner_id) memberIdSet.add(String(group.owner_id));
    for (const m of membersRes.data ?? []) {
      if (m.user_id) memberIdSet.add(String(m.user_id));
    }
    if (!memberIdSet.has(auth.user.id)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Resolve tagged usernames ONLY among actual members of this group (excluding sender)
    const { data: matchedUsers } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id, username')
      .in('id', Array.from(memberIdSet));

    const targetIds: string[] = [];
    for (const u of matchedUsers ?? []) {
      const uid = String(u.id ?? '');
      const uname = String(u.username ?? '').trim().toLowerCase();
      if (uid && uid !== auth.user.id && uname && handles.has(uname)) {
        targetIds.push(uid);
      }
    }

    if (targetIds.length > 0) {
      const senderName =
        senderRes.data?.name || senderRes.data?.username || 'Someone';
      const snippet =
        rawText.length > 140 ? `${rawText.slice(0, 137)}...` : rawText;
      const groupName = group.name || 'a group';
      after(async () => {
        try {
          await sendFcmToUsers(supabaseAdmin, targetIds, {
            title: `${senderName} tagged you in ${groupName}`,
            body: snippet,
            data: {
              screen: 'group_chat',
              notification_type: 'group_message',
              group_id: groupId,
            },
            priority: 'high',
          });
        } catch {
          // Non-fatal
        }
      });
    }

    return NextResponse.json({ ok: true, notified: targetIds.length });
  }

  if (body.action === 'delete_group' && body.groupId) {
    const { error } = await userClient.rpc('delete_chat_group', {
      p_group_id: body.groupId,
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to delete group', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}
