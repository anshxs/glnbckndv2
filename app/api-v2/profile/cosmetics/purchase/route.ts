import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

async function getGooglePlayAccessToken(serviceAccountJson: string): Promise<string> {
  const creds = JSON.parse(serviceAccountJson) as {
    client_email: string;
    private_key: string;
    token_uri?: string;
  };
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(
    JSON.stringify({
      iss: creds.client_email,
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: creds.token_uri || 'https://oauth2.googleapis.com/token',
      exp: now + 3600,
      iat: now,
    }),
  );
  const signInput = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signInput);
  const signature = base64Url(signer.sign(creds.private_key));
  const assertion = `${signInput}.${signature}`;

  const tokenRes = await fetch(
    creds.token_uri || 'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    },
  );
  if (!tokenRes.ok) {
    throw new Error(`Google OAuth failed (${tokenRes.status})`);
  }
  const tokenJson = (await tokenRes.json()) as { access_token?: string };
  if (!tokenJson.access_token) {
    throw new Error('Missing Google OAuth access_token');
  }
  return tokenJson.access_token;
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const body = await readJsonBody<{
    cosmeticId?: string;
    method?: 'gems' | 'google_play';
    productId?: string;
    purchaseToken?: string;
    orderId?: string;
    packageName?: string;
  }>(request);

  const cosmeticId = body.cosmeticId?.trim();
  const method = body.method;
  if (!cosmeticId || (method !== 'gems' && method !== 'google_play')) {
    return NextResponse.json(
      { error: 'Invalid request', message: 'cosmeticId and valid method required.' },
      { status: 400 },
    );
  }

  if (method === 'gems') {
    const { data, error } = await supabaseAdmin.rpc('purchase_cosmetic_with_gems', {
      p_user_id: auth.user.id,
      p_cosmetic_id: cosmeticId,
    });

    if (error) {
      return NextResponse.json(
        { error: 'Purchase failed', message: error.message },
        { status: 500 },
      );
    }

    const result = (data ?? {}) as {
      ok?: boolean;
      error?: string;
      newBalance?: number;
      alreadyOwned?: boolean;
    };
    if (!result.ok) {
      return NextResponse.json(
        { error: 'Purchase failed', message: result.error || 'Unable to unlock item' },
        { status: 400 },
      );
    }

    return NextResponse.json({
      ok: true,
      data: {
        owned: true,
        cosmeticId,
        newBalance: result.newBalance ?? null,
        alreadyOwned: result.alreadyOwned ?? false,
      },
    });
  }

  // Google Play Billing verification (for INR-only items)
  const productId = body.productId?.trim();
  const purchaseToken = body.purchaseToken?.trim();
  const orderId = body.orderId?.trim() || null;
  const packageName = process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.absolute.glenn';

  if (!productId || !purchaseToken) {
    return NextResponse.json(
      {
        error: 'Invalid Play receipt',
        message: 'productId and purchaseToken are required.',
      },
      { status: 400 },
    );
  }

  const { data: catalogItem, error: catErr } = await supabaseAdmin
    .from('profile_cosmetics_catalog')
    .select('id, price_type, price_amount, play_product_id, is_active')
    .eq('id', cosmeticId)
    .eq('is_active', true)
    .maybeSingle();

  if (catErr || !catalogItem) {
    return NextResponse.json(
      { error: 'Not found', message: 'Cosmetic not found' },
      { status: 404 },
    );
  }

  if (
    catalogItem.price_type !== 'inr' ||
    !catalogItem.play_product_id ||
    catalogItem.play_product_id !== productId
  ) {
    return NextResponse.json(
      {
        error: 'Invalid product',
        message: 'This cosmetic is not configured for this Google Play product.',
      },
      { status: 400 },
    );
  }

  // Idempotent / replay check
  const { data: existingToken } = await supabaseAdmin
    .from('user_owned_cosmetics')
    .select('user_id, cosmetic_id')
    .eq('play_purchase_token', purchaseToken)
    .maybeSingle();

  if (existingToken) {
    if (existingToken.user_id === auth.user.id) {
      return NextResponse.json({
        ok: true,
        data: { owned: true, cosmeticId, alreadyOwned: true },
      });
    }
    return NextResponse.json(
      { error: 'Token already used', message: 'Purchase token already claimed.' },
      { status: 409 },
    );
  }

  const serviceAccountJson = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (!serviceAccountJson) {
    return NextResponse.json(
      {
        error: 'Billing verification unavailable',
        message: 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is not configured on backend.',
      },
      { status: 503 },
    );
  }

  try {
    const accessToken = await getGooglePlayAccessToken(serviceAccountJson);
    const verifyUrl = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(
      packageName,
    )}/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(
      purchaseToken,
    )}`;

    const playRes = await fetch(verifyUrl, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!playRes.ok) {
      return NextResponse.json(
        {
          error: 'Play verification failed',
          message: `Google Play returned HTTP ${playRes.status}`,
        },
        { status: 400 },
      );
    }

    const playData = (await playRes.json()) as {
      purchaseState?: number;
      acknowledgementState?: number;
      orderId?: string;
      obfuscatedExternalAccountId?: string;
    };

    // 0 = Purchased, 1 = Canceled, 2 = Pending
    if (playData.purchaseState !== 0) {
      return NextResponse.json(
        {
          error: 'Purchase incomplete',
          message: 'Google Play purchase is pending or canceled.',
        },
        { status: 400 },
      );
    }

    if (
      playData.obfuscatedExternalAccountId &&
      playData.obfuscatedExternalAccountId !== auth.user.id
    ) {
      return NextResponse.json(
        {
          error: 'Account mismatch',
          message: 'This Google Play purchase belongs to a different account.',
        },
        { status: 403 },
      );
    }

    if (playData.acknowledgementState === 0) {
      await fetch(`${verifyUrl}:acknowledge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      }).catch(() => {});
    }

    const { error: insertErr } = await supabaseAdmin
      .from('user_owned_cosmetics')
      .upsert(
        {
          user_id: auth.user.id,
          cosmetic_id: cosmeticId,
          purchase_type: 'google_play',
          amount_paid: Number(catalogItem.price_amount ?? 0) || 0,
          play_order_id: playData.orderId || orderId,
          play_purchase_token: purchaseToken,
        },
        { onConflict: 'user_id,cosmetic_id' },
      );

    if (insertErr) {
      if (insertErr.code === '23505') {
        return NextResponse.json(
          { error: 'Token already used', message: 'Purchase token already claimed.' },
          { status: 409 },
        );
      }
      return NextResponse.json(
        { error: 'Failed to grant cosmetic', message: insertErr.message },
        { status: 500 },
      );
    }

    return NextResponse.json({
      ok: true,
      data: { owned: true, cosmeticId },
    });
  } catch (err) {
    return NextResponse.json(
      {
        error: 'Play verification error',
        message: err instanceof Error ? err.message : 'Verification failed',
      },
      { status: 500 },
    );
  }
}
