import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ALLOWED_STATUSES = new Set(['ringing', 'active', 'declined', 'ended', 'missed']);

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { id } = await context.params;
  const sessionId = id?.trim();
  if (!sessionId) {
    return NextResponse.json({ error: 'Missing session id' }, { status: 400 });
  }

  const body = await readJsonBody<{ status?: string }>(request);
  const status = body.status?.trim();
  if (!status || !ALLOWED_STATUSES.has(status)) {
    return NextResponse.json({ error: 'Invalid status' }, { status: 400 });
  }

  const updatePayload: Record<string, unknown> = { status };
  if (status === 'declined' || status === 'ended' || status === 'missed') {
    updatePayload.ended_at = new Date().toISOString();
  }

  const { data, error } = await supabaseAdmin
    .from('call_sessions')
    .update(updatePayload)
    .eq('id', sessionId)
    .select()
    .maybeSingle();

  if (error) {
    console.error('[api-v2/calls/sessions/[id]] PATCH failed:', error);
    return NextResponse.json(
      { error: 'Failed to update call session', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}
