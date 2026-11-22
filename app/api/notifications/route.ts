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

interface NotificationData {
  liker_id?: string;
  follower_id?: string;
  user_id?: string;
  actor_id?: string;
  sender_id?: string;
  profile_user_id?: string;
  post_id?: string;
  message_id?: string;
  image_url?: string;
  [key: string]: unknown;
}

interface RawNotification {
  id: string;
  user_id: string;
  type: string;
  title: string;
  message: string;
  data: NotificationData | string | null;
  is_read: boolean;
  created_at: string;
  updated_at: string;
}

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
      .select('id, user_id, type, title, message, data, is_read, created_at')
      .eq('user_id', authUser.id)
      .not('type', 'in', `(${EXCLUDED_MESSAGE_TYPES.join(',')})`)
      .order('created_at', { ascending: false })
      .limit(limit);

    if (before) {
      query = query.lt('created_at', before);
    }

    const { data: rawRows, error: notifError } = await query;

    if (notifError) {
      console.error('[Notifications API Error]:', notifError);
      return jsonError('Failed to fetch notifications.', 500, notifError.message);
    }

    const rawNotifications = (rawRows || []) as unknown as RawNotification[];

    // Secondary filter to ensure no message notifications are ever returned
    const notifications = rawNotifications.filter((n) => {
      const type = (n.type || '').toLowerCase();
      if (EXCLUDED_MESSAGE_TYPES.includes(type)) return false;
      if (type.startsWith('message') || type.startsWith('chat')) return false;
      return true;
    });

    // 2. Collect Actor IDs & Post IDs to batch hydrate
    const actorIds = new Set<string>();
    const postIds = new Set<string>();

    for (const notif of notifications) {
      let data: NotificationData = {};
      if (typeof notif.data === 'string') {
        try {
          data = JSON.parse(notif.data);
        } catch {
          data = {};
        }
      } else if (notif.data && typeof notif.data === 'object') {
        data = notif.data;
      }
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
    const usersMap: Record<string, Record<string, unknown>> = {};
    if (actorIds.size > 0) {
      const { data: userData } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, username, name, ffname, avatarurl, is_bluetick, is_redtick')
        .in('id', Array.from(actorIds));

      if (userData) {
        for (const user of userData) {
          usersMap[user.id] = user as Record<string, unknown>;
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
      .map((n) => {
        const data = n.data as NotificationData;
        return data?.follower_id || data?.user_id;
      })
      .filter((id): id is string => typeof id === 'string' && id.length > 0);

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
      const data = (notif.data || {}) as NotificationData;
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
      if (!postImage && typeof data.large_icon === 'string' && data.large_icon.trim().length > 0) {
        postImage = data.large_icon.trim();
      }
      if (!postImage && typeof data.post_image === 'string' && data.post_image.trim().length > 0) {
        postImage = data.post_image.trim();
      }
      if (!postImage && typeof data.image_url === 'string' && data.image_url.trim().length > 0) {
        postImage = data.image_url.trim();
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
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('[Notifications GET Error]:', err);
    return jsonError('Internal server error loading notifications.', 500, errorMsg);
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

  let body: { notification_ids?: string[]; mark_all_read?: boolean } = {};
  try {
    body = (await req.json()) as { notification_ids?: string[]; mark_all_read?: boolean };
  } catch {
    // Body optional
  }

  const { notification_ids, mark_all_read } = body;

  try {
    // Try RPC first for reliable server-side execution
    try {
      const { error: rpcErr } = await supabaseAdmin.rpc('mark_user_notifications_read', {
        p_user_id: authUser.id,
        p_notification_ids: notification_ids && notification_ids.length > 0 ? notification_ids : null,
      });
      if (!rpcErr) {
        return jsonSuccess({ updated: true });
      }
    } catch {
      // Fallback to direct query below
    }

    if (mark_all_read) {
      await supabaseAdmin
        .from('user_notifications')
        .update({ is_read: true })
        .eq('user_id', authUser.id)
        .eq('is_read', false)
        .not('type', 'in', `(${EXCLUDED_MESSAGE_TYPES.join(',')})`);
    } else if (Array.isArray(notification_ids) && notification_ids.length > 0) {
      await supabaseAdmin
        .from('user_notifications')
        .update({ is_read: true })
        .eq('user_id', authUser.id)
        .in('id', notification_ids);
    }

    return jsonSuccess({ updated: true });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('[Notifications PATCH Error]:', err);
    return jsonError('Failed to update notifications status.', 500, errorMsg);
  }
}
