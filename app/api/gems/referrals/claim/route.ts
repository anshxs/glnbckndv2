import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * POST /api/gems/referrals/claim
 * Claims a referral reward for the authenticated user with persistent device fraud protection.
 * Body: { referral_code: string, device_id?: string }
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to apply referral code.');
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError('Invalid JSON request body.');
  }

  const referralCode = body?.referral_code?.toString().trim().toUpperCase() ?? '';
  const deviceId = body?.device_id?.toString().trim() ?? '';

  if (!/^[A-Za-z0-9]{6}$/.test(referralCode)) {
    return jsonError('Enter a valid 6 character referral code.', 400);
  }

  try {
    const { data, error } = await supabaseAdmin.rpc(
      'claim_referral_reward_for_user',
      {
        p_referred_user_id: authUser.id,
        p_referral_code: referralCode,
        p_device_id: deviceId || null,
      }
    );

    if (error || !data) {
      return jsonError(error?.message ?? 'Unable to apply referral code.', 400);
    }

    // If fake referral / duplicate device was detected:
    // Return structured payload so client can complete login without rewarding gems
    if (data.fraud_detected === true) {
      return jsonSuccess(data);
    }

    if (data.success !== true) {
      return jsonError(data.message ?? 'Unable to apply referral code.', 400);
    }

    return jsonSuccess(data);
  } catch (err: any) {
    return jsonError(err?.message || 'Failed to claim referral reward.', 500);
  }
}

