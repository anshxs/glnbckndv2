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
    const { id, groupId } = await context.params;

    if (!id || !groupId) {
      return jsonError('Tournament ID and Group ID are required', 400);
    }

    // 1. Verify group exists and belongs to tournament
    const { data: group, error: groupError } = await supabaseAdmin
      .from('tournament_groups')
      .select(`
        id,
        group_name,
        group_number,
        stage:tournament_stages(tournament_id, stage_name)
      `)
      .eq('id', groupId)
      .single();

    if (groupError || !group) {
      return jsonNotFound('Group lobby not found');
    }

    if ((group.stage as any)?.tournament_id !== id) {
      return jsonError('Group does not belong to this tournament', 400);
    }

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

    if (!existingMember) {
      await supabaseAdmin.from('tournament_group_chat_members').insert({
        chat_id: chat.id,
        user_id: authUser.id,
        role: 'participant',
      });
    }

    // 4. Fetch all members with user profiles
    const { data: members, error: memError } = await supabaseAdmin
      .from('tournament_group_chat_members')
      .select(`
        id,
        user_id,
        role,
        joined_at,
        profile:sensitive_userdata(id, name, username, avatarurl)
      `)
      .eq('chat_id', chat.id)
      .order('joined_at', { ascending: true });

    if (memError) {
      console.error('[Group Chat Members Error]:', memError);
    }

    return jsonSuccess({
      chat: {
        id: chat.id,
        group_id: groupId,
        group_name: group.group_name,
        chat_name: chat.chat_name,
        status: chat.status,
      },
      members: (members || []).map((m: any) => ({
        id: m.id,
        user_id: m.user_id,
        role: m.role,
        joined_at: m.joined_at,
        name: m.profile?.name || m.profile?.username || 'Gamer',
        username: m.profile?.username || '',
        avatar_url: m.profile?.avatarurl || null,
      })),
      total_members: (members || []).length,
    });
  } catch (err: any) {
    console.error('[Group Chat Exception]:', err);
    return jsonError('Internal server error loading group chat', 500, err?.message);
  }
}
