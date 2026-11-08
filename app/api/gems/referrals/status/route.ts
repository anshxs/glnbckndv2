import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET /api/gems/referrals/status
 * Fetches referral code, total referrals, and reward stats for the authenticated user.
 */
export async function GET(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to view referral status.');
  }

  try {
    const { data, error } = await supabaseAdmin.rpc(
      'get_referral_status_for_user',
      { p_user_id: authUser.id }
    );

    if (error || !data) {
      return jsonError(error?.message ?? 'Unable to fetch referral status.', 400);
    }

    return jsonSuccess(data);
  } catch (err: any) {
    return jsonError(err?.message || 'Failed to fetch referral status.', 500);
  }
}

