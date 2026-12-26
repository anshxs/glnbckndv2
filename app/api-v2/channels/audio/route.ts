import { NextRequest, NextResponse } from 'next/server';

import { getAuthenticatedUser } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_AUDIO_BYTES = 8 * 1024 * 1024; // 8 MB
const DEFAULT_BUCKET = process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'media';

export async function POST(request: NextRequest) {
  try {
    const user = await getAuthenticatedUser(request);
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const formData = await request.formData();
    const channelId = String(formData.get('channelId') ?? '').trim();
    const file = formData.get('file');

    if (!channelId || !(file instanceof File)) {
      return NextResponse.json(
        { error: 'channelId and audio file are required.' },
        { status: 400 },
      );
    }

    // Verify sender is owner or admin of this channel
    const { data: mem } = await supabaseAdmin
      .from('channel_members')
      .select('role')
      .eq('channel_id', channelId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (!mem || (mem.role !== 'owner' && mem.role !== 'admin')) {
      return NextResponse.json(
        { error: 'Only channel admins and owner can upload audio.' },
        { status: 403 },
      );
    }

    if (file.size === 0 || file.size > MAX_AUDIO_BYTES) {
      return NextResponse.json(
        { error: 'Audio file must be under 8 MB.' },
        { status: 400 },
      );
    }

    const extMatch = file.name.toLowerCase().match(/\.(m4a|aac|mp3|ogg|wav|webm)$/);
    const ext = extMatch ? extMatch[1] : 'm4a';
    const contentType =
      file.type && file.type.startsWith('audio/')
        ? file.type
        : ext === 'mp3'
          ? 'audio/mpeg'
          : ext === 'wav'
            ? 'audio/wav'
            : 'audio/mp4';

    const filePath = `channel_audio/${channelId}_${Date.now()}.${ext}`;
    const buffer = Buffer.from(await file.arrayBuffer());

    const { error: upErr } = await supabaseAdmin.storage
      .from(DEFAULT_BUCKET)
      .upload(filePath, buffer, {
        contentType,
        cacheControl: '31536000',
        upsert: true,
      });

    if (upErr) {
      return NextResponse.json({ error: upErr.message }, { status: 500 });
    }

    const { data: pub } = supabaseAdmin.storage
      .from(DEFAULT_BUCKET)
      .getPublicUrl(filePath);

    return NextResponse.json({ ok: true, url: pub.publicUrl });
  } catch (err) {
    console.error('[api-v2/channels/audio] error:', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Audio upload failed' },
      { status: 500 },
    );
  }
}
