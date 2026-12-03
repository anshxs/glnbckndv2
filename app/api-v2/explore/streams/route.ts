import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function extractYouTubeVideoId(url: string): string | null {
  if (!url) return null;
  const regExp =
    /^.*(?:(?:youtu\.be\/|v\/|vi\/|u\/\w\/|embed\/|shorts\/|live\/)|(?:(?:watch)?\?v(?:i)?=|\&v(?:i)?=))([^#&?]*).*/;
  const match = url.match(regExp);
  return match && match[1]?.length === 11 ? match[1] : null;
}

export async function GET(request: NextRequest) {
  try {
    const { data, error } = await supabaseAdmin
      .from('live_streams')
      .select('id, stream_url, display, display_order, created_at')
      .eq('display', true)
      .order('display_order', { ascending: true })
      .order('created_at', { ascending: false });

    if (error) {
      if (
        error.code === '42P01' ||
        error.code === 'PGRST205' ||
        error.message?.includes('does not exist')
      ) {
        return NextResponse.json({
          success: true,
          streams: [],
          notice: 'live_streams table pending migration',
        });
      }
      return NextResponse.json(
        { success: false, error: error.message, streams: [] },
        { status: 500 }
      );
    }

    const streams = (data || []).map((stream: any) => {
      const videoId = extractYouTubeVideoId(stream.stream_url);
      const thumbnail = videoId
        ? `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`
        : null;

      return {
        id: stream.id,
        stream_url: stream.stream_url,
        thumbnail_url: thumbnail,
        youtube_video_id: videoId,
        display: stream.display,
        display_order: stream.display_order ?? 0,
        created_at: stream.created_at,
      };
    });

    return NextResponse.json(
      {
        success: true,
        streams,
      },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
        },
      }
    );
  } catch (err: any) {
    return NextResponse.json(
      {
        success: false,
        error: err?.message || 'Internal server error',
        streams: [],
      },
      { status: 500 }
    );
  }
}
