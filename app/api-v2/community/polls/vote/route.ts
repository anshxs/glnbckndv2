import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface PollOption {
  id: string;
  text: string;
}

interface PollData {
  question: string;
  options: PollOption[];
  results_public?: boolean;
  theme?: string;
  style?: string;
  allow_multiple?: boolean;
  expires_at?: string | null;
}

/**
 * POST /api-v2/community/polls/vote
 * Cast or change a vote on a community poll post.
 * Returns vote counts only when results_public !== false OR caller is the post author.
 */
export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const body = await readJsonBody<{
    messageId?: string;
    optionIds?: string[];
  }>(request);

  const messageId = body.messageId?.trim() ?? '';
  const requestedIds = Array.isArray(body.optionIds)
    ? Array.from(
        new Set(body.optionIds.map((id) => String(id).trim()).filter(Boolean)),
      )
    : [];

  if (!messageId || requestedIds.length === 0) {
    return NextResponse.json(
      { error: 'messageId and optionIds are required' },
      { status: 400 },
    );
  }

  const { data: post, error: postErr } = await supabaseAdmin
    .from('community_messages')
    .select('id, user_id, poll_data')
    .eq('id', messageId)
    .maybeSingle();

  if (postErr || !post) {
    return NextResponse.json({ error: 'Poll not found' }, { status: 404 });
  }

  const poll = post.poll_data as PollData | null;
  if (!poll || !Array.isArray(poll.options) || poll.options.length < 2) {
    return NextResponse.json(
      { error: 'This post does not contain a poll' },
      { status: 400 },
    );
  }

  if (poll.expires_at) {
    const expMs = Date.parse(String(poll.expires_at));
    if (Number.isFinite(expMs) && Date.now() > expMs) {
      return NextResponse.json(
        { error: 'This poll has ended' },
        { status: 400 },
      );
    }
  }

  const validOptionIds = new Set(poll.options.map((o) => String(o.id)));
  const selectedIds = requestedIds.filter((id) => validOptionIds.has(id));
  if (selectedIds.length === 0) {
    return NextResponse.json(
      { error: 'Invalid poll option' },
      { status: 400 },
    );
  }
  const finalSelection =
    poll.allow_multiple === true ? selectedIds : [selectedIds[0]];

  const { error: voteErr } = await supabaseAdmin
    .from('community_poll_votes')
    .upsert(
      {
        message_id: messageId,
        user_id: userId,
        option_ids: finalSelection,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'message_id,user_id' },
    );

  if (voteErr) {
    return NextResponse.json(
      { error: 'Failed to record vote', message: voteErr.message },
      { status: 500 },
    );
  }

  const isAuthor = String(post.user_id) === userId;
  const resultsPublic = poll.results_public !== false;
  const canSeeResults = resultsPublic || isAuthor;

  const { data: allVotes } = await supabaseAdmin
    .from('community_poll_votes')
    .select('option_ids')
    .eq('message_id', messageId);

  const voteList = (allVotes ?? []) as Array<{ option_ids?: unknown }>;
  const totalVotes = voteList.length;
  const countsByOption: Record<string, number> = {};
  if (canSeeResults) {
    for (const opt of poll.options) {
      countsByOption[String(opt.id)] = 0;
    }
    for (const v of voteList) {
      const ids = Array.isArray(v.option_ids) ? v.option_ids : [];
      for (const oid of ids) {
        const key = String(oid);
        if (key in countsByOption) {
          countsByOption[key] += 1;
        }
      }
    }
  }

  return NextResponse.json({
    ok: true,
    data: {
      myVoteOptionIds: finalSelection,
      totalVotes,
      countsByOption: canSeeResults ? countsByOption : {},
      canSeeResults,
    },
  });
}
