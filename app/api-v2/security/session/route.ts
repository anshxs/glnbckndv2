import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import {
  createUserSupabaseClient,
  extractBearerToken,
  supabaseAdmin,
} from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    action?: string;
    app_version?: string;
    device_info?: string;
  }>(request);
  const action = body.action?.trim() || 'register';
  const token = extractBearerToken(request);
  const client = token ? createUserSupabaseClient(token) : supabaseAdmin;

  if (action === 'validate') {
    const { error } = await client.rpc('validate_session');
    if (error) {
      return NextResponse.json(
        { error: error.message, message: error.message },
        { status: 400 },
      );
    }
    return NextResponse.json({ ok: true });
  }

  const { error } = await client.rpc('register_app_session', {
    app_version: body.app_version ?? '',
    device_info: body.device_info ?? 'Unknown',
  });

  if (error) {
    return NextResponse.json(
      { error: error.message, message: error.message },
      { status: 400 },
    );
  }

  return NextResponse.json({ ok: true });
}
