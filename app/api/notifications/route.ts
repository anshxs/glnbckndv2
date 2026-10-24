import { NextRequest } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';

const EXCLUDED_MESSAGE_TYPES = [
  'chat',
  'message_received',
  'message_reaction',
  'message_reply',
  'group_message',
  'group_chat',
  'direct_message',
  'message',
];

/**
 * GET /api/notifications
 * Securely fetches user notifications excluding message/chat notifications.
 * Automatically hydrates actor users, post images for post likes, and follow statuses on the server.
 */
export async function GET(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to access notifications.');
  }

  try {
    const { searchParams } = new URL(req.url);
    const limit = parseInt(searchParams.get('limit') || '50', 10);
    const before = searchParams.get('before');

    // 1. Fetch user notifications excluding message/chat types
    let query = supabaseAdmin
      .from('user_notifications')
      .select('id, user_id, type, title, message, data, is_read, created_at, updated_at')
      .eq('user_id', authUser.id)
      .not('type', 'in', `(${EXCLUDED_MESSAGE_TYPES.map((t) => `"${t}"`).join(',')})`)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (before) {
      query = query.lt('created_at', before);
    }

    const { data: rawNotifications, error: notifError } = await query;

    if (notifError) {
      console.error('[Notifications API Error]:', notifError);
      return jsonError('Failed to fetch notifications.', 500, notifError.message);
    }

    // Secondary filter to ensure no message notifications are ever returned
    const notifications = (rawNotifications || []).filter((n) => {
      const type = (n.type || '').toLowerCase();
      if (EXCLUDED_MESSAGE_TYPES.includes(type)) return false;
      if (type.startsWith('message') || type.startsWith('chat')) return false;
      return true;
    });

    // 2. Collect Actor IDs & Post IDs to batch hydrate
    const actorIds = new Set<string>();
    const postIds = new Set<string>();

    for (const notif of notifications) {
      let data: any = notif.data;
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          data = {};
        }
      }
      if (!data || typeof data !== 'object') data = {};
      notif.data = data;

      const actorId =
        data.liker_id ||
        data.follower_id ||
        data.user_id ||
        data.actor_id ||
        data.sender_id ||
        data.profile_user_id;

      if (actorId && typeof actorId === 'string' && actorId !== authUser.id) {
        actorIds.add(actorId);
      }

      const postId = data.post_id || data.message_id;
      if (postId && typeof postId === 'string') {
        postIds.add(postId);
      }
    }

    // 3. Batch fetch sensitive_userdata for actors
    const usersMap: Record<string, any> = {};
    if (actorIds.size > 0) {
      const { data: userData } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, username, name, ffname, avatarurl, is_bluetick, is_redtick')
        .in('id', Array.from(actorIds));

      if (userData) {
        for (const user of userData) {
          usersMap[user.id] = user;
        }
      }
    }

    // 4. Batch fetch community_messages for post images
    const postsMap: Record<string, { image_url?: string; image_urls?: string[]; text?: string }> = {};
    if (postIds.size > 0) {
      const { data: postsData } = await supabaseAdmin
        .from('community_messages')
        .select('id, image_url, image_urls, text')
        .in('id', Array.from(postIds));

      if (postsData) {
        for (const post of postsData) {
          postsMap[post.id] = {
            image_url: post.image_url,
            image_urls: post.image_urls,
            text: post.text,
          };
        }
      }
    }

    // 5. Batch fetch following IDs for new_follower notifications
    const followingIds = new Set<string>();
    const followerIds = notifications
      .filter((n) => n.type === 'new_follower')
      .map((n) => n.data?.follower_id || n.data?.user_id)
      .filter(Boolean);

    if (followerIds.length > 0) {
      const { data: followRows } = await supabaseAdmin
        .from('followers')
        .select('following_id')
        .eq('follower_id', authUser.id)
        .in('following_id', followerIds);

      if (followRows) {
        for (const row of followRows) {
          if (row.following_id) followingIds.add(row.following_id);
        }
      }
    }

    // 6. Enrich notifications with hydrated objects
    const enrichedNotifications = notifications.map((notif) => {
      const data = notif.data || {};
      const actorId =
        data.liker_id ||
        data.follower_id ||
        data.user_id ||
        data.actor_id ||
        data.profile_user_id;

      const postId = data.post_id || data.message_id;
      const post = postId ? postsMap[postId] : null;

      let postImage: string | null = null;
      if (post) {
        if (post.image_url && typeof post.image_url === 'string' && post.image_url.trim().length > 0) {
          postImage = post.image_url.trim();
        } else if (Array.isArray(post.image_urls) && post.image_urls.length > 0) {
          postImage = post.image_urls[0];
        }
      }
      if (!postImage && data.image_url) {
        postImage = data.image_url;
      }

      return {
        ...notif,
        actor_user: actorId ? usersMap[actorId] || null : null,
        post_image: postImage,
        is_following_back: actorId ? followingIds.has(actorId) : false,
      };
    });

    // 7. Also fetch active announcements
    const { data: announcements } = await supabaseAdmin
      .from('announcements')
      .select('id, message, onclick, created_at')
      .eq('display', true)
      .order('created_at', { ascending: false })
      .limit(10);

    return jsonSuccess({
      notifications: enrichedNotifications,
      announcements: announcements || [],
      unread_count: enrichedNotifications.filter((n) => !n.is_read).length,
    });
  } catch (err: any) {
    console.error('[Notifications GET Error]:', err);
    return jsonError('Internal server error loading notifications.', 500, err?.message);
  }
}

/**
 * PATCH /api/notifications
 * Marks specific notification(s) or all notifications as read.
 * Body: { notification_ids?: string[], mark_all_read?: boolean }
 */
export async function PATCH(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to update notifications.');
  }

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    // Body optional
  }

  const { notification_ids, mark_all_read } = body;

  try {
    if (mark_all_read) {
      await supabaseAdmin
        .from('user_notifications')
        .update({ is_read: true, updated_at: new Date().toISOString() })
        .eq('user_id', authUser.id)
        .eq('is_read', false);
    } else if (Array.isArray(notification_ids) && notification_ids.length > 0) {
      await supabaseAdmin
        .from('user_notifications')
        .update({ is_read: true, updated_at: new Date().toISOString() })
        .eq('user_id', authUser.id)
        .in('id', notification_ids);
    }

    return jsonSuccess({ updated: true });
  } catch (err: any) {
    console.error('[Notifications PATCH Error]:', err);
    return jsonError('Failed to update notifications status.', 500, err?.message);
  }
}
