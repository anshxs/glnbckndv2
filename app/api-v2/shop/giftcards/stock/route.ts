import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const amountParam = searchParams.get('amount');
    const amount = amountParam ? Number.parseInt(amountParam, 10) : null;

    let query = supabaseAdmin
      .from('play_gift_card_codes')
      .select('id', { count: 'exact', head: true })
      .eq('is_used', false);

    if (amount && Number.isInteger(amount)) {
      query = query.eq('amount', amount);
    }

    const { count, error } = await query;
    if (error) {
      return NextResponse.json(
        { count: 0, available: false, error: error.message },
        { status: 200 },
      );
    }

    const availableCount = count ?? 0;
    return NextResponse.json({
      count: availableCount,
      available: availableCount > 0,
    });
  } catch (error) {
    return NextResponse.json(
      {
        count: 0,
        available: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 200 },
    );
  }
}

