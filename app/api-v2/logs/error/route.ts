import { NextRequest, NextResponse } from 'next/server';

import { blockApiV2IfMaintenance, readJsonBody } from '@/lib/api-v2-guards';
import { getAuthenticatedUser } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NETWORK_NOISE_PATTERNS = [
  'authretryablefetchexception',
  'socketexception',
  'failed host lookup',
  'no address associated with hostname',
  'software caused connection abort',
  'connection reset by peer',
  'connection closed while receiving data',
  'connection timed out',
  'connection terminated during handshake',
  'handshakeexception',
  'network is unreachable',
  'broken pipe',
  'timeoutexception',
  'errno = 7',
  'errno = 103',
  'errno = 104',
  'errno = 110',
  'errno = 111',
  'errno = 113',
];

function isNetworkNoise(message: string): boolean {
  const lower = message.toLowerCase();
  return NETWORK_NOISE_PATTERNS.some((pattern) => lower.includes(pattern));
}

function truncateSafe(input: string, maxCodeUnits: number): string {
  if (input.length <= maxCodeUnits) return input;
  let end = maxCodeUnits;
  const code = input.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return input.slice(0, end);
}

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

  // Silently ignore transient client connectivity/DNS errors so old and new
  // app builds never flood app_error_logs when users lose signal.
  if (isNetworkNoise(message)) {
    return NextResponse.json({ ok: true, skipped: 'network_noise' });
  }

  const { error } = await supabaseAdmin.from('app_error_logs').insert({
    user_id: authUserId,
    source:
      typeof body.source === 'string' ? truncateSafe(body.source, 80) : 'app',
    message: truncateSafe(message, 4000),
    stack:
      typeof body.stack === 'string' ? truncateSafe(body.stack, 12000) : null,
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
