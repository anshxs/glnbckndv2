import { NextRequest, NextResponse } from 'next/server';

import { AuthenticatedUser, getAuthenticatedUser } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase';
import { serverCache } from '@/lib/server-cache';

const MAINTENANCE_CACHE_KEY = 'app_config:maintenance';
const MAINTENANCE_CACHE_TTL_MS = 15_000; // 15 seconds

type AuthGuardResult =
  | { user: AuthenticatedUser; response?: never }
  | { user?: never; response: NextResponse };

export async function requireApiV2Auth(
  request: NextRequest,
): Promise<AuthGuardResult> {
  const user = await getAuthenticatedUser(request);
  if (!user) {
    return {
      response: NextResponse.json(
        {
          error: 'Unauthorized',
          message: 'Invalid or missing authentication token.',
        },
        { status: 401 },
      ),
    };
  }

  return { user };
}

export async function blockApiV2IfMaintenance(): Promise<NextResponse | null> {
  let maintenanceState = serverCache.get<{
    maintenance_mode: boolean;
    maintenance_message: string | null;
  }>(MAINTENANCE_CACHE_KEY);

  if (!maintenanceState) {
    const { data, error } = await supabaseAdmin
      .from('app_config')
      .select('maintenance_mode, maintenance_message')
      .eq('id', 1)
      .maybeSingle();

    if (error) {
      console.error('API v2 maintenance check failed:', error);
      return NextResponse.json(
        {
          error: 'Server configuration unavailable',
          message: 'Unable to verify Glenn maintenance status.',
        },
        { status: 503 },
      );
    }

    maintenanceState = {
      maintenance_mode: data?.maintenance_mode === true,
      maintenance_message: data?.maintenance_message ?? null,
    };
    serverCache.set(MAINTENANCE_CACHE_KEY, maintenanceState, MAINTENANCE_CACHE_TTL_MS);
  }

  if (maintenanceState.maintenance_mode) {
    return NextResponse.json(
      {
        error: 'MAINTENANCE_MODE',
        message:
          maintenanceState.maintenance_message ||
          'Glenn is under maintenance right now. Please try again later.',
      },
      { status: 503 },
    );
  }

  return null;
}

export async function readJsonBody<T = Record<string, unknown>>(
  request: NextRequest,
): Promise<T> {
  try {
    const text = await request.text();
    if (!text.trim()) return {} as T;
    return JSON.parse(text) as T;
  } catch {
    return {} as T;
  }
}
