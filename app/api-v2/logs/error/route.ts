import { NextRequest, NextResponse } from 'next/server';

import { blockApiV2IfMaintenance, readJsonBody } from '@/lib/api-v2-guards';
import { getAuthenticatedUser } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  let authUserId: string | null = null;
  try {
    const authUser = await getAuthenticatedUser(request);
    authUserId = authUser?.id ?? null;
  } catch {
    authUserId = null;
  }

  const body = await readJsonBody<{
    source?: string;
    message?: string;
    stack?: string | null;
    context?: Record<string, unknown> | null;
  }>(request);

  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) {
    return NextResponse.json({ error: 'message is required' }, { status: 400 });
  }

  const { error } = await supabaseAdmin.from('app_error_logs').insert({
    user_id: authUserId,
    source: typeof body.source === 'string' ? body.source.slice(0, 80) : 'app',
    message: message.slice(0, 4000),
    stack:
      typeof body.stack === 'string' ? body.stack.slice(0, 12000) : null,
    context: body.context ?? null,
  });

  if (error) {
    const missingTable =
      error.code === 'PGRST205' ||
      error.code === '42P01' ||
      error.message.includes("Could not find the table 'public.app_error_logs'");
    if (missingTable) {
      return NextResponse.json(
        { ok: false, skipped: 'table_missing' },
        { status: 200 },
      );
    }
    return NextResponse.json(
      { error: 'Failed to log error', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
