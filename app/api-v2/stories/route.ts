import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { resolveVideoPlaybackUrl } from '@/lib/r2-utils';
import {
  createUserSupabaseClient,
  extractBearerToken,
  supabaseAdmin,
} from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const STORY_COLS =
  'id, user_id, story_type, image_url, text_content, link_url, post_id, spark_id, gradient_colors, media_offset_x, media_offset_y, media_scale, media_rotation, story_overlays, created_at';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const { searchParams } = new URL(request.url);
  const type = searchParams.get('type')?.trim() || 'feed';

  if (type === 'active_check') {
    const targetUserId = searchParams.get('userId')?.trim();
    if (!targetUserId) {
      return NextResponse.json(
        { error: 'userId is required' },
        { status: 400 },
      );
    }
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabaseAdmin
      .from('user_stories')
      .select('id')
      .eq('user_id', targetUserId)
      .gte('created_at', since)
      .limit(1);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to check active story', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, hasActive: (data?.length ?? 0) > 0 });
  }

  if (type === 'viewers') {
    const storyId = searchParams.get('storyId')?.trim();
    if (!storyId) {
      return NextResponse.json(
        { error: 'storyId is required' },
        { status: 400 },
      );
    }
    const token = extractBearerToken(request);
    const client = token ? createUserSupabaseClient(token) : supabaseAdmin;
    const { data, error } = await client.rpc('get_story_viewers', {
      p_story_id: storyId,
    });
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load story viewers', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  if (type === 'post') {
    const postId = searchParams.get('postId')?.trim();
    if (!postId) {
      return NextResponse.json(
        { error: 'postId is required' },
        { status: 400 },
      );
    }
    const { data, error } = await supabaseAdmin
      .from('community_messages')
      .select('*')
      .eq('id', postId)
      .maybeSingle();
    if (error) {
      return NextResponse.json(
        { error: 'Failed to load post', message: error.message },
        { status: 500 },
      );
    }
    if (!data) {
      return NextResponse.json({ ok: true, data: null });
    }
    let author: unknown = null;
    if (data.user_id) {
      const { data: authorRes } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl, is_bluetick, is_redtick')
        .eq('id', data.user_id)
        .maybeSingle();
      author = authorRes ?? null;
    }
    let pollSummary: Record<string, unknown> | null = null;
    if (data.poll_data && typeof data.poll_data === 'object') {
      const poll = data.poll_data as {
        options?: Array<{ id?: unknown }>;
        results_public?: boolean;
      };
      const canSeeResults =
        poll.results_public !== false || String(data.user_id ?? '') === userId;
      const { data: votes, error: votesErr } = await supabaseAdmin
        .from('community_poll_votes')
        .select('user_id, option_ids')
        .eq('message_id', postId);
      if (!votesErr) {
        const list = (votes ?? []) as Array<{
          user_id?: string | null;
          option_ids?: unknown;
        }>;
        const myVote = list.find((v) => String(v.user_id ?? '') === userId);
        const countsByOption: Record<string, number> = {};
        if (canSeeResults && Array.isArray(poll.options)) {
          for (const opt of poll.options) {
            if (opt.id != null) countsByOption[String(opt.id)] = 0;
          }
          for (const v of list) {
            const ids = Array.isArray(v.option_ids) ? v.option_ids : [];
            for (const oid of ids) {
              const key = String(oid);
              if (key in countsByOption) countsByOption[key] += 1;
            }
          }
        }
        pollSummary = {
          myVoteOptionIds: Array.isArray(myVote?.option_ids)
            ? myVote.option_ids.map((x) => String(x))
            : [],
          totalVotes: list.length,
          countsByOption: canSeeResults ? countsByOption : {},
          canSeeResults,
        };
      }
    }

    return NextResponse.json({
      ok: true,
      data: {
        ...data,
        author,
        ...(pollSummary ? { poll_summary: pollSummary } : {}),
      },
    });
  }

  // Feed: self + following
  const [meRes, followingRes] = await Promise.all([
    supabaseAdmin
      .from('sensitive_userdata')
      .select('avatarurl, name, username')
      .eq('id', userId)
      .maybeSingle(),
    supabaseAdmin
      .from('followers')
      .select('following_id')
      .eq('follower_id', userId),
  ]);

  const allowedUserIds = Array.from(
    new Set([
      userId,
      ...(followingRes.data ?? [])
        .map((r) => r.following_id?.toString())
        .filter((id): id is string => Boolean(id)),
    ]),
  );

  const nowIso = new Date().toISOString();
  const dayAgoIso = new Date(Date.now() - 24 * 3600_000).toISOString();

  const { data: stories, error } = await supabaseAdmin
    .from('user_stories')
    .select(STORY_COLS)
    .gt('expires_at', nowIso)
    .gte('created_at', dayAgoIso)
    .in('user_id', allowedUserIds)
    .order('created_at', { ascending: false });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load stories', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({
    ok: true,
    data: {
      avatarUrl: meRes.data?.avatarurl ?? null,
      displayName: meRes.data?.name ?? meRes.data?.username ?? null,
      stories: stories ?? [],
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
    storyId?: string;
    storyType?: string;
    postId?: string;
    sparkId?: string;
    linkUrl?: string;
    imageUrl?: string;
    text_content?: unknown;
    gradient_colors?: unknown;
    media_offset_x?: unknown;
    media_offset_y?: unknown;
    media_scale?: unknown;
    media_rotation?: unknown;
    story_overlays?: unknown;
    postIds?: string[];
    sparkIds?: string[];
    userIds?: string[];
  }>(request);

  if (body.action === 'create') {
    const storyType = body.storyType?.trim() || 'post';
    if (storyType === 'spark' && body.sparkId) {
      const sparkPayload: Record<string, unknown> = {
        user_id: auth.user.id,
        story_type: 'spark',
        spark_id: body.sparkId,
        text_content: '',
        gradient_colors: body.gradient_colors ?? [],
        media_offset_x: body.media_offset_x ?? 0,
        media_offset_y: body.media_offset_y ?? 0,
        media_scale: body.media_scale ?? 1,
        media_rotation: body.media_rotation ?? 0,
        story_overlays: body.story_overlays ?? [],
      };

      const { error: sparkErr } = await supabaseAdmin
        .from('user_stories')
        .insert(sparkPayload);
      if (!sparkErr) {
        return NextResponse.json({ ok: true });
      }
      console.warn('[api-v2/stories] spark insert failed, trying link fallback:', sparkErr.message);

      const fallbackPayload: Record<string, unknown> = {
        user_id: auth.user.id,
        story_type: 'link',
        link_url: `glenn://spark/${body.sparkId}`,
        text_content: '',
        gradient_colors: body.gradient_colors ?? [],
        media_offset_x: body.media_offset_x ?? 0,
        media_offset_y: body.media_offset_y ?? 0,
        media_scale: body.media_scale ?? 1,
        media_rotation: body.media_rotation ?? 0,
        story_overlays: body.story_overlays ?? [],
      };
      const { error: fbErr } = await supabaseAdmin
        .from('user_stories')
        .insert(fallbackPayload);
      if (fbErr) {
        console.error('[api-v2/stories] spark fallback insert failed:', fbErr.message);
        return NextResponse.json(
          { error: 'Failed to create story', message: fbErr.message },
          { status: 500 },
        );
      }
      return NextResponse.json({ ok: true });
    }

    const insertPayload: Record<string, unknown> = {
      user_id: auth.user.id,
      story_type: storyType,
    };
    if (body.postId) insertPayload.post_id = body.postId;
    if (body.linkUrl) insertPayload.link_url = body.linkUrl;
    if (body.imageUrl) insertPayload.image_url = body.imageUrl;
    if (body.text_content !== undefined) insertPayload.text_content = body.text_content;
    if (body.gradient_colors !== undefined) insertPayload.gradient_colors = body.gradient_colors;
    if (body.media_offset_x !== undefined) insertPayload.media_offset_x = body.media_offset_x;
    if (body.media_offset_y !== undefined) insertPayload.media_offset_y = body.media_offset_y;
    if (body.media_scale !== undefined) insertPayload.media_scale = body.media_scale;
    if (body.media_rotation !== undefined) insertPayload.media_rotation = body.media_rotation;
    if (body.story_overlays !== undefined) insertPayload.story_overlays = body.story_overlays;

    const { error } = await supabaseAdmin
      .from('user_stories')
      .insert(insertPayload);
    if (error) {
      return NextResponse.json(
        { error: 'Failed to create story', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'record_view' && body.storyId) {
    const { error } = await supabaseAdmin.from('user_story_views').upsert(
      {
        story_id: body.storyId,
        viewer_id: auth.user.id,
        viewed_at: new Date().toISOString(),
      },
      { onConflict: 'story_id,viewer_id' },
    );
    if (error) {
      return NextResponse.json(
        { error: 'Failed to record story view', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === 'hydrate') {
    const postIds = Array.isArray(body.postIds)
      ? body.postIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    const sparkIds = Array.isArray(body.sparkIds)
      ? body.sparkIds.map((id) => String(id).trim()).filter(Boolean)
      : [];
    const userIds = new Set<string>(
      Array.isArray(body.userIds)
        ? body.userIds.map((id) => String(id).trim()).filter(Boolean)
        : [],
    );

    const [postsRes, sparksRes] = await Promise.all([
      postIds.length > 0
        ? supabaseAdmin
            .from('community_messages')
            .select('id, user_id, text, image_url, image_urls')
            .in('id', postIds)
        : Promise.resolve({ data: [] }),
      sparkIds.length > 0
        ? supabaseAdmin
            .from('sparks_videos')
            .select('id, creator_id, caption, thumbnail_url, video_url')
            .in('id', sparkIds)
        : Promise.resolve({ data: [] }),
    ]);

    const postsById: Record<string, unknown> = {};
    for (const p of postsRes.data ?? []) {
      if (p.id) {
        postsById[String(p.id)] = p;
        if (p.user_id) userIds.add(String(p.user_id));
      }
    }

    const sparksById: Record<string, unknown> = {};
    await Promise.all(
      (sparksRes.data ?? []).map(async (s) => {
        if (!s.id) return;
        const resolvedUrl = s.video_url
          ? await resolveVideoPlaybackUrl(String(s.video_url))
          : '';
        sparksById[String(s.id)] = {
          ...s,
          video_url: resolvedUrl,
          user_id: s.creator_id ?? null,
        };
        if (s.creator_id) userIds.add(String(s.creator_id));
      }),
    );

    const usersById: Record<string, unknown> = {};
    const userList = Array.from(userIds);
    if (userList.length > 0) {
      const { data: users } = await supabaseAdmin
        .from('sensitive_userdata')
        .select('id, name, username, avatarurl, is_bluetick, is_redtick')
        .in('id', userList);
      for (const u of users ?? []) {
        if (u.id) usersById[String(u.id)] = u;
      }
    }

    return NextResponse.json({
      ok: true,
      data: { postsById, sparksById, usersById },
    });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}

export async function DELETE(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { searchParams } = new URL(request.url);
  const storyId = searchParams.get('storyId')?.trim();
  if (!storyId) {
    return NextResponse.json(
      { error: 'storyId is required' },
      { status: 400 },
    );
  }

  const { error } = await supabaseAdmin
    .from('user_stories')
    .delete()
    .eq('id', storyId)
    .eq('user_id', auth.user.id);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to delete story', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
