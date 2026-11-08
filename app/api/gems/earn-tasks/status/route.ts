import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * GET or POST /api/gems/earn-tasks/status
 * Returns earn task completion & claim statuses for authenticated user.
 */
export async function GET(req: NextRequest) {
  return handleStatus(req);
}

export async function POST(req: NextRequest) {
  return handleStatus(req);
}

async function handleStatus(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to fetch task statuses.');
  }

  try {
    const { data, error } = await supabaseAdmin.rpc(
      'get_earn_task_statuses_for_user',
      { p_user_id: authUser.id }
    );

    if (error) {
      return jsonError(error.message, 400);
    }

    return jsonSuccess(data);
  } catch (err: any) {
    return jsonError(err?.message || 'Failed to fetch task statuses.', 500);
  }
}

