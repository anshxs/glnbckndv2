import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type FeedbackBody = {
  action?: unknown;
  feedbackId?: unknown;
  category?: unknown;
  title?: unknown;
  message?: unknown;
};

type FeedbackReplyRow = {
  id: string;
  feedback_id: string;
  sender_id: string | null;
  sender_role: string;
  message: string;
  created_at: string;
};

const ALLOWED_CATEGORIES = new Set([
  'feedback',
  'idea',
  'bug',
  'feature_request',
  'child_safety',
  'other',
]);

function cleanText(value: unknown, maxLength: number) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { data: feedbackRows, error } = await supabaseAdmin
    .from('user_feedback')
    .select('*')
    .eq('user_id', auth.user.id)
    .order('created_at', { ascending: false });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load feedback', message: error.message },
      { status: 500 },
    );
  }

  const rows = (feedbackRows ?? []) as Array<Record<string, unknown>>;
  const ids = rows
    .map((r) => (r.id ? String(r.id) : null))
    .filter((id): id is string => typeof id === 'string' && id.length > 0);

  const repliesByFeedback: Record<string, FeedbackReplyRow[]> = {};
  if (ids.length > 0) {
    // Gracefully handle environments where user_feedback_replies migration isn't applied yet.
    const { data: replyRows, error: replyErr } = await supabaseAdmin
      .from('user_feedback_replies')
      .select('id, feedback_id, sender_id, sender_role, message, created_at')
      .in('feedback_id', ids)
      .order('created_at', { ascending: true });

    if (!replyErr && Array.isArray(replyRows)) {
      for (const raw of replyRows) {
        const r = raw as FeedbackReplyRow;
        if (!r.feedback_id) continue;
        (repliesByFeedback[String(r.feedback_id)] ??= []).push(r);
      }
    }
  }

  const enriched = rows.map((row) => {
    const id = String(row.id ?? '');
    const replies = repliesByFeedback[id] ?? [];
    const lastReply = replies.length > 0 ? replies[replies.length - 1] : null;
    const rawStatus = typeof row.status === 'string' ? row.status : 'open';
    return {
      ...row,
      status: rawStatus,
      replies,
      reply_count: replies.length,
      last_reply_at: lastReply?.created_at ?? null,
    };
  });

  return NextResponse.json({ ok: true, data: enriched });
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiV2Auth(request);
    if (auth.response) return auth.response;

    const parsedData = await readJsonBody<FeedbackBody>(request);
    const maintenanceResponse = await blockApiV2IfMaintenance();
    if (maintenanceResponse) return maintenanceResponse;

    // Follow-up reply on an existing feedback ticket
    if (parsedData.action === 'reply') {
      const feedbackId = cleanText(parsedData.feedbackId, 80);
      const replyMessage = cleanText(parsedData.message, 2000);
      if (!feedbackId || !replyMessage) {
        return NextResponse.json(
          {
            error: 'Invalid request',
            message: 'Feedback ID and reply message are required.',
          },
          { status: 400 },
        );
      }

      const { data: ticket, error: ticketErr } = await supabaseAdmin
        .from('user_feedback')
        .select('id, user_id')
        .eq('id', feedbackId)
        .maybeSingle();

      if (ticketErr || !ticket) {
        return NextResponse.json(
          { error: 'Not found', message: 'Feedback ticket not found.' },
          { status: 404 },
        );
      }
      if (String(ticket.user_id) !== auth.user.id) {
        return NextResponse.json(
          { error: 'Forbidden', message: 'You cannot reply to this ticket.' },
          { status: 403 },
        );
      }

      const { data: reply, error: insertErr } = await supabaseAdmin
        .from('user_feedback_replies')
        .insert({
          feedback_id: feedbackId,
          sender_id: auth.user.id,
          sender_role: 'user',
          message: replyMessage,
        })
        .select('id, feedback_id, sender_id, sender_role, message, created_at')
        .single();

      if (insertErr) throw insertErr;

      // Re-open the ticket so admins see the user's follow-up
      await supabaseAdmin
        .from('user_feedback')
        .update({
          status: 'open',
          updated_at: new Date().toISOString(),
        })
        .eq('id', feedbackId);

      return NextResponse.json({
        ok: true,
        apiVersion: 'v2',
        data: reply,
      });
    }

    // Create new feedback ticket
    const category =
      typeof parsedData.category === 'string' &&
      ALLOWED_CATEGORIES.has(parsedData.category)
        ? parsedData.category
        : 'other';
    const title = cleanText(parsedData.title, 120);
    const message = cleanText(parsedData.message, 2000);

    if (!title || !message) {
      return NextResponse.json(
        { error: 'Invalid request', message: 'Title and message are required.' },
        { status: 400 },
      );
    }

    const { data, error } = await supabaseAdmin
      .from('user_feedback')
      .insert({
        user_id: auth.user.id,
        category,
        title,
        message,
      })
      .select('id, user_id, category, title, message, created_at')
      .single();

    if (error) throw error;

    return NextResponse.json({
      apiVersion: 'v2',
      authenticated: true,
      data,
      userId: auth.user.id,
    });
  } catch (error) {
    console.error('Feedback API v2 error:', error);
    return NextResponse.json(
      {
        error: 'Feedback submit failed',
        message:
          error instanceof Error ? error.message : 'Unable to submit feedback.',
      },
      { status: 500 },
    );
  }
}
