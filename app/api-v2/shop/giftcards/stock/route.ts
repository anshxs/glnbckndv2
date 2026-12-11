import { NextRequest, NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const amountParam = searchParams.get('amount');
    const amount = amountParam ? Number.parseInt(amountParam, 10) : null;

    if (!amount) {
      const { data: rows, error: rowsErr } = await supabaseAdmin
        .from('play_gift_card_codes')
        .select('amount')
        .eq('is_used', false);

      if (rowsErr) {
        return NextResponse.json(
          { count: 0, available: false, byAmount: {}, error: rowsErr.message },
          { status: 200 },
        );
      }

      const byAmount: Record<string, number> = {};
      for (const row of rows ?? []) {
        const amt = Number(row.amount ?? 0);
        if (Number.isInteger(amt) && amt > 0) {
          byAmount[String(amt)] = (byAmount[String(amt)] ?? 0) + 1;
        }
      }
      const total = (rows ?? []).length;
      return NextResponse.json({
        count: total,
        available: total > 0,
        byAmount,
      });
    }

    const { count, error } = await supabaseAdmin
      .from('play_gift_card_codes')
      .select('id', { count: 'exact', head: true })
      .eq('is_used', false)
      .eq('amount', amount);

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

