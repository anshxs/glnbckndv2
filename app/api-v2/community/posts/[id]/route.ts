import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { id: postId } = await context.params;
  const userId = auth.user.id;
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('mode')?.trim();

  if (mode === 'likes') {
    const { data, error } = await supabaseAdmin
      .from('community_message_likes_view')
      .select(
        'liker_id, username, name, avatarurl, rank, is_bluetick, is_redtick, created_at',
      )
      .eq('message_id', postId)
      .order('created_at', { ascending: false })
      .limit(10);

    if (error) {
      return NextResponse.json(
        { error: 'Failed to load post likes', message: error.message },
        { status: 500 },
      );
    }
    return NextResponse.json({ ok: true, data: data ?? [] });
  }

  const authorId = searchParams.get('authorId')?.trim();

  const [
    postRes,
    authorRes,
    myLikeRes,
    likesCountRes,
    commentsRes,
    repliesRes,
  ] = await Promise.all([
    supabaseAdmin
      .from('community_messages')
      .select('id, user_id, text, image_url, image_urls, poll_data, created_at')
      .eq('id', postId)
      .maybeSingle(),
    authorId
      ? supabaseAdmin
          .from('sensitive_userdata')
          .select('id, username, name, avatarurl, is_bluetick, is_redtick')
          .eq('id', authorId)
          .maybeSingle()
      : Promise.resolve({ data: null as Record<string, unknown> | null }),
    supabaseAdmin
      .from('community_likes')
      .select('id')
      .eq('message_id', postId)
      .eq('user_id', userId)
      .maybeSingle(),
    supabaseAdmin
      .from('community_likes')
      .select('id', { count: 'exact', head: true })
      .eq('message_id', postId),
    supabaseAdmin
      .from('community_comments')
      .select('*')
      .eq('message_id', postId)
      .is('parent_comment_id', null)
      .order('created_at', { ascending: false }),
    supabaseAdmin
      .from('community_comments')
      .select('*')
      .eq('message_id', postId)
      .not('parent_comment_id', 'is', null)
      .order('created_at', { ascending: true }),
  ]);

  const comments = (commentsRes.data ?? []) as Record<string, unknown>[];
  const replies = (repliesRes.data ?? []) as Record<string, unknown>[];
  const allComments = [...comments, ...replies];

  const commentUserIds = Array.from(
    new Set(
      allComments
        .map((c) => c.user_id?.toString())
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const allCommentIds = allComments
    .map((c) => c.id?.toString())
    .filter((id): id is string => Boolean(id));

  const [usersRes, commentLikesRes] = await Promise.all([
    commentUserIds.length > 0
      ? supabaseAdmin
          .from('sensitive_userdata')
          .select('id, username, name, avatarurl, rank, is_bluetick, is_redtick')
          .in('id', commentUserIds)
      : Promise.resolve({ data: [] }),
    allCommentIds.length > 0
      ? supabaseAdmin
          .from('community_comment_likes')
          .select('comment_id')
          .eq('user_id', userId)
          .in('comment_id', allCommentIds)
      : Promise.resolve({ data: [] }),
  ]);

  const usersMap: Record<string, unknown> = {};
  for (const u of usersRes.data ?? []) {
    if (u.id) usersMap[String(u.id)] = u;
  }

  for (const c of allComments) {
    const uid = c.user_id?.toString();
    if (uid && usersMap[uid]) {
      c.sensitive_userdata = usersMap[uid];
    }
  }

  const likedComments = (commentLikesRes.data ?? [])
    .map((l) => l.comment_id?.toString())
    .filter((id): id is string => Boolean(id));

  const postRow = (postRes.error ? null : postRes.data) as Record<
    string,
    unknown
  > | null;
  let pollSummary: Record<string, unknown> | null = null;
  if (postRow?.poll_data && typeof postRow.poll_data === 'object') {
    const poll = postRow.poll_data as {
      options?: Array<{ id?: unknown }>;
      results_public?: boolean;
    };
    const canSeeResults =
      poll.results_public !== false ||
      String(postRow.user_id ?? '') === userId;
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
      post: postRow
        ? {
            ...postRow,
            ...(pollSummary ? { poll_summary: pollSummary } : {}),
          }
        : null,
      postAuthor: authorRes.data ?? null,
      isLiked: myLikeRes.data != null,
      likesCount: likesCountRes.count ?? 0,
      comments,
      replies,
      likedComments,
    },
  });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { id: postId } = await context.params;
  const userId = auth.user.id;
  const body = await readJsonBody<{
    action?: string;
    liked?: boolean;
    content?: string;
    parentCommentId?: string | null;
    gifUrl?: string | null;
    createdAt?: string;
    commentId?: string;
  }>(request);

  if (body.action === 'set_like') {
    if (body.liked === false) {
      await supabaseAdmin
        .from('community_likes')
        .delete()
        .eq('message_id', postId)
        .eq('user_id', userId);
      return NextResponse.json({ ok: true, isLiked: false });
    }
    await supabaseAdmin
      .from('community_likes')
      .upsert(
        { message_id: postId, user_id: userId },
        { onConflict: 'message_id,user_id' },
      );
    return NextResponse.json({ ok: true, isLiked: true });
  }

  if (body.action === 'toggle_like') {
    const { data: existing } = await supabaseAdmin
      .from('community_likes')
      .select('id')
      .eq('message_id', postId)
      .eq('user_id', userId)
      .maybeSingle();

    if (existing) {
      await supabaseAdmin
        .from('community_likes')
        .delete()
        .eq('message_id', postId)
        .eq('user_id', userId);
      return NextResponse.json({ ok: true, isLiked: false });
    }

    await supabaseAdmin.from('community_likes').insert({
      message_id: postId,
      user_id: userId,
    });
    return NextResponse.json({ ok: true, isLiked: true });
  }

  if (body.action === 'toggle_comment_like' && body.commentId) {
    const { data: existing } = await supabaseAdmin
      .from('community_comment_likes')
      .select('id')
      .eq('comment_id', body.commentId)
      .eq('user_id', userId)
      .maybeSingle();

    if (existing) {
      await supabaseAdmin
        .from('community_comment_likes')
        .delete()
        .eq('comment_id', body.commentId)
        .eq('user_id', userId);
      return NextResponse.json({ ok: true, isLiked: false });
    }

    await supabaseAdmin.from('community_comment_likes').insert({
      comment_id: body.commentId,
      user_id: userId,
    });
    return NextResponse.json({ ok: true, isLiked: true });
  }

  if (body.action === 'add_comment') {
    const payload: Record<string, unknown> = {
      message_id: postId,
      user_id: userId,
      content: body.content ?? '',
    };
    if (body.parentCommentId) payload.parent_comment_id = body.parentCommentId;
    if (body.gifUrl) payload.gif_url = body.gifUrl;
    if (body.createdAt) payload.created_at = body.createdAt;

    let { data: inserted, error } = await supabaseAdmin
      .from('community_comments')
      .insert(payload)
      .select()
      .single();

    if (
      error &&
      payload.gif_url &&
      error.message.toLowerCase().includes('gif_url')
    ) {
      delete payload.gif_url;
      const retry = await supabaseAdmin
        .from('community_comments')
        .insert(payload)
        .select()
        .single();
      inserted = retry.data;
      error = retry.error;
    }

    if (error || !inserted) {
      return NextResponse.json(
        { error: 'Failed to add comment', message: error?.message },
        { status: 500 },
      );
    }

    const { data: userRes } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id, username, name, avatarurl, is_bluetick, is_redtick')
      .eq('id', userId)
      .maybeSingle();

    return NextResponse.json({
      ok: true,
      data: {
        ...inserted,
        sensitive_userdata: userRes ?? null,
      },
    });
  }

  return NextResponse.json({ error: 'Invalid action' }, { status: 400 });
}
