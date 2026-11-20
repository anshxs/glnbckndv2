import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized, jsonNotFound } from '@/lib/api-response';

interface RouteContext {
  params: Promise<{ id: string; groupId: string }>;
}

/**
 * GET /api/tournaments/[id]/groups/[groupId]/chat
 * Fetches group chat details & membership list.
 * Automatically initializes group chat and members on first access.
 */
export async function GET(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to access group chat.');
  }

  try {
    const { id: tournamentId, groupId } = await context.params;

    if (!tournamentId || !groupId) {
      return jsonError('Tournament ID and Group ID are required', 400);
    }

    // 1. Verify group exists and belongs to tournament
    const { data: group, error: groupError } = await supabaseAdmin
      .from('tournament_groups')
      .select(`
        id,
        group_name,
        group_number,
        host_id,
        stage:tournament_stages(tournament_id, stage_name)
      `)
      .eq('id', groupId)
      .single();

    if (groupError || !group) {
      return jsonNotFound('Group lobby not found');
    }

    if ((group.stage as any)?.tournament_id !== tournamentId) {
      return jsonError('Group does not belong to this tournament', 400);
    }

    // Determine host user ID for this match group
    let hostUserId: string | null = null;
    if (group.host_id) {
      const { data: hostRec } = await supabaseAdmin
        .from('tournament_hosts')
        .select('user_id')
        .eq('id', group.host_id)
        .maybeSingle();
      if (hostRec?.user_id) {
        hostUserId = hostRec.user_id;
      }
    }
    const isUserHost = hostUserId !== null && authUser.id === hostUserId;

    // 2. Fetch or initialize tournament_group_chats row
    let { data: chat } = await supabaseAdmin
      .from('tournament_group_chats')
      .select('id, group_id, chat_name, status, created_at')
      .eq('group_id', groupId)
      .maybeSingle();

    if (!chat) {
      const { data: newChat, error: chatCreateError } = await supabaseAdmin
        .from('tournament_group_chats')
        .insert({
          group_id: groupId,
          chat_name: `${group.group_name} Lobby Chat`,
          status: 'active',
        })
        .select()
        .single();

      if (chatCreateError || !newChat) {
        console.error('[Create Group Chat Error]:', chatCreateError);
        return jsonError('Failed to initialize group chat', 500, chatCreateError?.message || 'Chat creation failed');
      }
      chat = newChat;
    }

    if (!chat) {
      return jsonError('Group chat could not be retrieved', 500);
    }

    // 3. Ensure requesting user is enrolled in chat members
    const { data: existingMember } = await supabaseAdmin
      .from('tournament_group_chat_members')
      .select('id, role')
      .eq('chat_id', chat.id)
      .eq('user_id', authUser.id)
      .maybeSingle();

    const expectedRole = isUserHost ? 'host' : 'participant';
    if (!existingMember) {
      await supabaseAdmin.from('tournament_group_chat_members').insert({
        chat_id: chat.id,
        user_id: authUser.id,
        role: expectedRole,
      });
    } else if (isUserHost && existingMember.role !== 'host') {
      await supabaseAdmin
        .from('tournament_group_chat_members')
        .update({ role: 'host' })
        .eq('id', existingMember.id);
    }

    // 4. Fetch all members
    const { data: members, error: memError } = await supabaseAdmin
      .from('tournament_group_chat_members')
      .select('id, user_id, role, joined_at')
      .eq('chat_id', chat.id)
      .order('joined_at', { ascending: true });

    if (memError) {
      console.error('[Group Chat Members Error]:', memError);
    }

    // 5. Fetch recent messages
    const { data: messages, error: msgError } = await supabaseAdmin
      .from('tournament_group_chat_messages')
      .select('id, chat_id, user_id, message, media_url, created_at')
      .eq('chat_id', chat.id)
      .order('created_at', { ascending: true })
      .limit(100);

    if (msgError) {
      console.error('[Group Chat Messages Error]:', msgError);
    }

    // Collect all user IDs to resolve profiles from sensitive_userdata
    const allUserIds = new Set<string>();
    for (const m of members || []) {
      if (m.user_id) allUserIds.add(m.user_id);
    }
    for (const msg of messages || []) {
      if (msg.user_id) allUserIds.add(msg.user_id);
    }

    const profilesMap = new Map<string, any>();
    if (allUserIds.size > 0) {
      const { data: profiles } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl')
        .in('id', Array.from(allUserIds));

      if (profiles) {
        for (const p of profiles) {
          profilesMap.set(p.id, p);
        }
      }
    }

    const hostUserIds = new Set<string>();
    if (hostUserId) hostUserIds.add(hostUserId);

    return jsonSuccess({
      chat: {
        id: chat.id,
        group_id: groupId,
        group_name: group.group_name,
        chat_name: chat.chat_name,
        status: chat.status,
      },
      members: (members || []).map((m: any) => {
        const prof = profilesMap.get(m.user_id);
        return {
          id: m.id,
          user_id: m.user_id,
          role: m.role,
          joined_at: m.joined_at,
          name: prof?.name || prof?.username || 'Gamer',
          username: prof?.username || '',
          avatar_url: prof?.avatarurl || null,
        };
      }),
      total_members: (members || []).length,
      messages: (messages || []).map((msg: any) => {
        const prof = profilesMap.get(msg.user_id);
        const msgIsHost = hostUserIds.has(msg.user_id);
        return {
          id: msg.id,
          chat_id: msg.chat_id,
          user_id: msg.user_id,
          message: msg.message,
          media_url: msg.media_url,
          created_at: msg.created_at,
          name: prof?.name || prof?.username || 'Gamer',
          username: prof?.username || '',
          avatar_url: prof?.avatarurl || null,
          is_mine: msg.user_id === authUser.id,
          is_host: msgIsHost,
        };
      }),
    });
  } catch (err: any) {
    console.error('[Group Chat Exception]:', err);
    return jsonError('Internal server error loading group chat', 500, err?.message);
  }
}

/**
 * POST /api/tournaments/[id]/groups/[groupId]/chat
 * Send a message to group chat.
 */
export async function POST(req: NextRequest, context: RouteContext) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to send chat messages.');
  }

  try {
    const { id: tournamentId, groupId } = await context.params;

    if (!tournamentId || !groupId) {
      return jsonError('Tournament ID and Group ID are required', 400);
    }

    const body = await req.json().catch(() => ({}));
    const message = (body.message || '').trim();
    const mediaUrl = body.media_url || null;

    if (!message && !mediaUrl) {
      return jsonError('Message cannot be empty', 400);
    }

    // 1. Fetch group chat
    const { data: chat } = await supabaseAdmin
      .from('tournament_group_chats')
      .select('id, status')
      .eq('group_id', groupId)
      .maybeSingle();

    if (!chat) {
      return jsonNotFound('Group chat not found');
    }

    if (chat.status === 'locked' || chat.status === 'archived') {
      return jsonError('This chat is currently locked.', 400);
    }

    // 2. Insert message
    // Check if authUser is assigned host of this group
    const { data: grpData } = await supabaseAdmin
      .from('tournament_groups')
      .select('id, group_name, host_id, stage:tournament_stages(tournament_id, stage_name)')
      .eq('id', groupId)
      .maybeSingle();

    let isHostSender = false;
    if (grpData?.host_id) {
      const { data: hostRec } = await supabaseAdmin
        .from('tournament_hosts')
        .select('user_id')
        .eq('id', grpData.host_id)
        .maybeSingle();
      if (hostRec?.user_id === authUser.id) {
        isHostSender = true;
      }
    }
    if (!isHostSender) {
      const { data: hostSelf } = await supabaseAdmin
        .from('tournament_hosts')
        .select('id')
        .eq('user_id', authUser.id)
        .eq('is_active', true)
        .maybeSingle();
      if (hostSelf) {
        isHostSender = true;
      }
    }

    // Ensure member enrolled with proper role
    const { data: member } = await supabaseAdmin
      .from('tournament_group_chat_members')
      .select('id, role')
      .eq('chat_id', chat.id)
      .eq('user_id', authUser.id)
      .maybeSingle();

    if (!member) {
      await supabaseAdmin.from('tournament_group_chat_members').insert({
        chat_id: chat.id,
        user_id: authUser.id,
        role: isHostSender ? 'host' : 'participant',
      });
    } else if (isHostSender && member.role !== 'host') {
      await supabaseAdmin
        .from('tournament_group_chat_members')
        .update({ role: 'host' })
        .eq('id', member.id);
    }

    const { data: newMsg, error: insertError } = await supabaseAdmin
      .from('tournament_group_chat_messages')
      .insert({
        chat_id: chat.id,
        user_id: authUser.id,
        message,
        media_url: mediaUrl,
      })
      .select('id, chat_id, user_id, message, media_url, created_at')
      .single();

    if (insertError || !newMsg) {
      console.error('[Insert Group Chat Message Error]:', insertError);
      return jsonError('Failed to send message', 500, insertError?.message || 'Insert failed');
    }

    const { data: userProfile } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('name, username, avatarurl')
      .eq('id', authUser.id)
      .maybeSingle();

    const formatted = {
      id: newMsg.id,
      chat_id: newMsg.chat_id,
      user_id: newMsg.user_id,
      message: newMsg.message,
      media_url: newMsg.media_url,
      created_at: newMsg.created_at,
      name: userProfile?.name || userProfile?.username || 'Gamer',
      username: userProfile?.username || '',
      avatar_url: userProfile?.avatarurl || null,
      is_mine: true,
      is_host: isHostSender,
    };

    // 3. Dispatch Push Notifications & user_notifications to other group members
    try {
      const recipientIds = new Set<string>();

      // A. All enrolled chat members
      const { data: chatMembers } = await supabaseAdmin
        .from('tournament_group_chat_members')
        .select('user_id')
        .eq('chat_id', chat.id);

      (chatMembers || []).forEach((cm: any) => {
        if (cm.user_id && cm.user_id !== authUser.id) {
          recipientIds.add(cm.user_id);
        }
      });

      // B. All team captains & squad members in this group
      const { data: gEntries } = await supabaseAdmin
        .from('tournament_group_entries')
        .select('entry_id')
        .eq('group_id', groupId);

      const entryIds = (gEntries || []).map((ge: any) => ge.entry_id).filter(Boolean);
      if (entryIds.length > 0) {
        const { data: captains } = await supabaseAdmin
          .from('tournament_entries')
          .select('captain_id')
          .in('id', entryIds);

        (captains || []).forEach((c: any) => {
          if (c.captain_id && c.captain_id !== authUser.id) {
            recipientIds.add(c.captain_id);
          }
        });

        const { data: squad } = await supabaseAdmin
          .from('tournament_entry_members')
          .select('user_id')
          .in('entry_id', entryIds);

        (squad || []).forEach((s: any) => {
          if (s.user_id && s.user_id !== authUser.id) {
            recipientIds.add(s.user_id);
          }
        });
      }

      // C. Group host if not current sender
      if (grpData?.host_id) {
        const { data: hRec } = await supabaseAdmin
          .from('tournament_hosts')
          .select('user_id')
          .eq('id', grpData.host_id)
          .maybeSingle();

        if (hRec?.user_id && hRec.user_id !== authUser.id) {
          recipientIds.add(hRec.user_id);
        }
      }

      const recipientList = Array.from(recipientIds);
      if (recipientList.length > 0) {
        const senderDisplayName = formatted.name || 'Gamer';
        const groupDisplayName = grpData?.group_name || 'Group Lobby';
        const notifTitle = `💬 [${groupDisplayName}] ${senderDisplayName}`;
        const notifMsg = message || 'Sent an attachment';

        // 1. OneSignal Push Notification
        const onesignalAppId = process.env.ONESIGNAL_APP_ID || 'c7ea5ec3-5002-4bb3-ae91-6f7a0786dadb';
        const onesignalApiKey =
          process.env.ONESIGNAL_REST_API_KEY ||
          'os_v2_app_y7vf5q2qajf3hlurn55apbw23nfdfdhwb3eeikvyzhuxadqspwu6mavx4hm3x5wvht4zbz4odqennn327pfr7j3ngdhqe7ynuege3ay';

        if (onesignalAppId && onesignalApiKey) {
          fetch('https://onesignal.com/api/v1/notifications', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Basic ${onesignalApiKey}`,
            },
            body: JSON.stringify({
              app_id: onesignalAppId,
              include_aliases: { external_id: recipientList },
              include_external_user_ids: recipientList,
              target_channel: 'push',
              headings: { en: notifTitle },
              contents: { en: notifMsg },
              priority: 10,
              existing_android_channel_id: 'chat_messages_v3',
              android_channel_id: 'chat_messages_v3',
              android_accent_color: 'FF84EA00',
              android_sound: 'default',
              data: {
                screen: 'tournament_detail',
                tab: 'chat',
                type: 'tournament_group_chat',
                tournament_id: tournamentId,
                group_id: groupId,
                chat_id: chat.id,
              },
            }),
          }).catch((err) => console.error('[Group Chat OneSignal Push Error]:', err));
        }

        // 2. In-App Notifications
        const inAppRows = recipientList.map((uid) => ({
          user_id: uid,
          type: 'tournament_group_chat',
          title: notifTitle,
          message: notifMsg,
          data: {
            screen: 'tournament_detail',
            tab: 'chat',
            type: 'tournament_group_chat',
            tournament_id: tournamentId,
            group_id: groupId,
            chat_id: chat.id,
          },
          onclick: {
            screen: 'tournament_detail',
            tab: 'chat',
            tournament_id: tournamentId,
          },
          is_read: false,
          sent: true,
          created_at: new Date().toISOString(),
        }));

        try {
          await supabaseAdmin.from('user_notifications').insert(inAppRows);
        } catch (e) {
          console.error('[Insert Chat user_notifications Error]:', e);
        }
      }
    } catch (pushErr) {
      console.error('[Group Chat Push Exception]:', pushErr);
    }

    return jsonSuccess({ message: formatted });
  } catch (err: any) {
    console.error('[Send Group Message Exception]:', err);
    return jsonError('Internal server error sending message', 500, err?.message);
  }
}

