import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function getOwnedDesignerId(userId: string): Promise<string | null> {
  const { data } = await supabaseAdmin
    .from('designers')
    .select('id')
    .eq('user_id', userId)
    .maybeSingle();
  return data?.id ? String(data.id) : null;
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const designerId = await getOwnedDesignerId(auth.user.id);
  if (!designerId) {
    return NextResponse.json({ ok: true, data: [] });
  }

  const { data, error } = await supabaseAdmin
    .from('designer_payment_qrs')
    .select('*')
    .eq('designer_id', designerId)
    .order('is_default', { ascending: false })
    .order('created_at', { ascending: false });

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load payment QRs', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? [] });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const designerId = await getOwnedDesignerId(auth.user.id);
  if (!designerId) {
    return NextResponse.json(
      { error: 'Only linked GFX artists can add payment QRs.' },
      { status: 403 },
    );
  }

  const body = await readJsonBody<{
    label?: string;
    upiId?: string;
    payeeName?: string;
    qrImageUrl?: string;
    isDefault?: boolean;
  }>(request);

  const upiId = (body.upiId ?? '').trim();
  if (!upiId || !upiId.includes('@')) {
    return NextResponse.json(
      { error: 'A valid UPI ID (e.g. name@upi) is required.' },
      { status: 400 },
    );
  }

  const { count } = await supabaseAdmin
    .from('designer_payment_qrs')
    .select('id', { count: 'exact', head: true })
    .eq('designer_id', designerId);

  const shouldBeDefault = body.isDefault === true || (count ?? 0) === 0;
  if (shouldBeDefault) {
    await supabaseAdmin
      .from('designer_payment_qrs')
      .update({ is_default: false })
      .eq('designer_id', designerId);
  }

  const { data, error } = await supabaseAdmin
    .from('designer_payment_qrs')
    .insert({
      designer_id: designerId,
      label: (body.label ?? 'Primary UPI').trim() || 'Primary UPI',
      upi_id: upiId,
      payee_name: (body.payeeName ?? '').trim(),
      qr_image_url: body.qrImageUrl?.trim() || null,
      is_default: shouldBeDefault,
    })
    .select()
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to add payment QR', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data });
}

export async function PATCH(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const designerId = await getOwnedDesignerId(auth.user.id);
  if (!designerId) {
    return NextResponse.json(
      { error: 'Only linked GFX artists can update payment QRs.' },
      { status: 403 },
    );
  }

  const body = await readJsonBody<{
    qrId?: string;
    isDefault?: boolean;
    label?: string;
  }>(request);

  const qrId = body.qrId?.trim();
  if (!qrId) {
    return NextResponse.json({ error: 'qrId is required.' }, { status: 400 });
  }

  if (body.isDefault === true) {
    await supabaseAdmin
      .from('designer_payment_qrs')
      .update({ is_default: false })
      .eq('designer_id', designerId);
  }

  const updates: Record<string, unknown> = {};
  if (body.isDefault !== undefined) updates.is_default = body.isDefault === true;
  if (typeof body.label === 'string' && body.label.trim()) {
    updates.label = body.label.trim();
  }

  const { data, error } = await supabaseAdmin
    .from('designer_payment_qrs')
    .update(updates)
    .eq('id', qrId)
    .eq('designer_id', designerId)
    .select()
    .maybeSingle();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to update QR', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data: data ?? null });
}

export async function DELETE(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const designerId = await getOwnedDesignerId(auth.user.id);
  if (!designerId) {
    return NextResponse.json(
      { error: 'Only linked GFX artists can remove payment QRs.' },
      { status: 403 },
    );
  }

  const { searchParams } = new URL(request.url);
  const qrId = searchParams.get('qrId')?.trim();
  if (!qrId) {
    return NextResponse.json({ error: 'qrId is required.' }, { status: 400 });
  }

  const { error } = await supabaseAdmin
    .from('designer_payment_qrs')
    .delete()
    .eq('id', qrId)
    .eq('designer_id', designerId);

  if (error) {
    return NextResponse.json(
      { error: 'Failed to remove QR', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true });
}
