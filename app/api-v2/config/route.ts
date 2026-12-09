import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const { data, error } = await supabaseAdmin
    .from('app_config')
    .select(
      'maintenance_mode, maintenance_message, minimum_version, download_url',
    )
    .eq('id', 1)
    .single();

  if (error) {
    return NextResponse.json(
      { error: 'Failed to load app config', message: error.message },
      { status: 500 },
    );
  }

  return NextResponse.json({ ok: true, data });
}
