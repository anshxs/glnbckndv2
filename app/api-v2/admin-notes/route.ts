import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const { data, error } = await supabaseAdmin
    .from('adminnotes')
    .select('*')
    .eq('user_id', auth.user.id)
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load admin notes', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    phone_number?: string;
    device_info?: Record<string, unknown>;
    vpn_detection?: boolean;
  }>(request);

  const upsertPayload: Record<string, unknown> = {
    user_id: auth.user.id,
  };

  if (typeof body.phone_number === 'string') {
    upsertPayload.phone_number = body.phone_number;
  }

  if (body.device_info && typeof body.device_info === 'object') {
    const { data: existing } = await supabaseAdmin
      .from('adminnotes')
      .select('device_info')
      .eq('user_id', auth.user.id)
      .maybeSingle();

    const devices = Array.isArray(existing?.device_info)
      ? [...(existing.device_info as Record<string, unknown>[])]
      : [];
    const incomingId = body.device_info.device_id;
    const exists = devices.some((d) => d?.device_id === incomingId);
    if (!exists) {
      devices.push(body.device_info);
    }
    upsertPayload.device_info = devices;
  }

  if (body.vpn_detection === true) {
    const { data: existing } = await supabaseAdmin
      .from('adminnotes')
      .select('vpn_detection')
      .eq('user_id', auth.user.id)
      .maybeSingle();

    const vpnDetections = Array.isArray(existing?.vpn_detection)
      ? [...(existing.vpn_detection as Record<string, unknown>[])]
      : [];
    vpnDetections.push({
      is_vpn: true,
      timestamp: new Date().toISOString(),
    });
    if (vpnDetections.length > 50) {
      vpnDetections.splice(0, vpnDetections.length - 50);
    }
    upsertPayload.vpn_detection = vpnDetections;
  }

  const { error } = await supabaseAdmin
    .from('adminnotes')
    .upsert(upsertPayload, { onConflict: 'user_id' });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to update admin notes', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
