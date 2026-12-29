import { NextRequest, NextResponse } from 'next/server';

import { guardApiV2Request } from '@/lib/api-v2-guards';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface CosmeticCatalogItem {
  id: string;
  name: string;
  overlayUrl: string | null;
  priceType: string;
  priceAmount: number;
  playProductId: string | null;
}

/**
 * GET /api-v3/wallet
 *
 * Consolidated single-roundtrip endpoint for Wallet & Redeem screen.
 * Replaces 5 separate /api-v2 calls:
 *   wallet, wallet/transactions, shop/products, shop/giftcards/stock,
 *   and profile/cosmetics?catalog=1.
 * /api-v2 stays completely untouched so old apps never break.
 */
export async function GET(request: NextRequest) {
  const guard = await guardApiV2Request(request);
  if (guard.response) return guard.response;

  const userId = guard.user.id;
  const { searchParams } = new URL(request.url);
  const rawTxLimit = Number(searchParams.get('txLimit') ?? '30');
  const txLimit = Number.isFinite(rawTxLimit)
    ? Math.min(Math.max(Math.trunc(rawTxLimit), 1), 100)
    : 30;

  try {
    const [walletRes, txRes, ownedRes, catalogRes, sharedCatalog] =
      await Promise.all([
        supabaseAdmin
          .from('wallets')
          .select('*')
          .eq('user_id', userId)
          .maybeSingle(),
        supabaseAdmin
          .from('transactions')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: false })
          .limit(txLimit),
        supabaseAdmin
          .from('user_owned_cosmetics')
          .select('cosmetic_id')
          .eq('user_id', userId),
        supabaseAdmin
          .from('profile_cosmetics_catalog')
          .select(
            'id, kind, name, overlay_url, price_type, price_amount, play_product_id, sort_order',
          )
          .eq('is_active', true)
          .order('sort_order', { ascending: true })
          .order('created_at', { ascending: true }),
        serverCache.getOrSetStale(
          'wallet:shared_catalog_v2',
          60_000,
          10 * 60_000,
          async () => {
            const [productsRes, giftCardsRes] = await Promise.all([
              supabaseAdmin
                .from('products')
                .select(
                  'id, name, description, category, images, mrp, selling_price, stock, is_active, requires_customization, customization_label, splash_color',
                )
                .eq('is_active', true)
                .order('category')
                .order('created_at', { ascending: false }),
              supabaseAdmin
                .from('play_gift_card_codes')
                .select('amount')
                .eq('is_used', false),
            ]);

            const giftCardStocks: Record<string, number> = {};
            if (!giftCardsRes.error) {
              for (const row of giftCardsRes.data ?? []) {
                const amt = Number(row.amount ?? 0);
                if (Number.isInteger(amt) && amt > 0) {
                  giftCardStocks[String(amt)] =
                    (giftCardStocks[String(amt)] ?? 0) + 1;
                }
              }
            }

            return {
              productsRes,
              giftCardStocks,
            };
          },
        ),
      ]);

    const { productsRes, giftCardStocks } = sharedCatalog;

    const frames: CosmeticCatalogItem[] = [];
    const themes: CosmeticCatalogItem[] = [];
    if (!catalogRes.error) {
      for (const row of catalogRes.data ?? []) {
        const item: CosmeticCatalogItem = {
          id: String(row.id),
          name: String(row.name),
          overlayUrl: row.overlay_url ? String(row.overlay_url) : null,
          priceType: row.price_type ? String(row.price_type) : 'free',
          priceAmount: Number(row.price_amount ?? 0) || 0,
          playProductId: row.play_product_id
            ? String(row.play_product_id)
            : null,
        };
        if (row.kind === 'theme') {
          themes.push(item);
        } else if (row.kind === 'frame') {
          frames.push(item);
        }
      }
    }

    const ownedIds = ownedRes.error
      ? []
      : (ownedRes.data ?? [])
          .map((r) => String(r.cosmetic_id))
          .filter(Boolean);

    return NextResponse.json(
      {
        ok: true,
        apiVersion: 'v3',
        data: {
          wallet: walletRes.error ? null : (walletRes.data ?? null),
          transactions: txRes.error ? [] : (txRes.data ?? []),
          products: productsRes.error ? [] : (productsRes.data ?? []),
          giftCardStocks,
          cosmetics: { frames, themes, ownedIds },
        },
      },
      {
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        },
      },
    );
  } catch (err) {
    console.error('[api-v3/wallet] GET error:', err);
    return NextResponse.json(
      {
        error: 'Failed to load wallet bundle',
        message: err instanceof Error ? err.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
