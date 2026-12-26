import { NextRequest, NextResponse } from 'next/server';

import { AuthenticatedUser, getAuthenticatedUser } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase';
import { serverCache } from '@/lib/server-cache';

const MAINTENANCE_CACHE_KEY = 'app_config:maintenance';
const MAINTENANCE_CACHE_TTL_MS = 180_000; // 3 minutes
const MAINTENANCE_STALE_TTL_MS = 15 * 60_000; // serve stale for up to 15m while revalidating

type MaintenanceState = {
  maintenance_mode: boolean;
  maintenance_message: string | null;
};

let maintenanceInFlight: Promise<MaintenanceState | null> | null = null;
let lastKnownMaintenance: { state: MaintenanceState; fetchedAt: number } | null = null;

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

/**
 * Runs maintenance + auth checks concurrently to remove 1 serial round-trip
 * on cold Fluid Compute instances.
 */
export async function guardApiV2Request(
  request: NextRequest,
): Promise<{ user: AuthenticatedUser; response?: never } | { user?: never; response: NextResponse }> {
  const [maintenance, auth] = await Promise.all([
    blockApiV2IfMaintenance(),
    requireApiV2Auth(request),
  ]);
  if (maintenance) return { response: maintenance };
  return auth;
}

async function refreshMaintenanceState(): Promise<MaintenanceState | null> {
  if (maintenanceInFlight) return maintenanceInFlight;
  maintenanceInFlight = (async () => {
    try {
      const { data, error } = await supabaseAdmin
        .from('app_config')
        .select('maintenance_mode, maintenance_message')
        .eq('id', 1)
        .maybeSingle();

      if (error) {
        console.error('API v2 maintenance check failed:', error);
        return null;
      }

      const next: MaintenanceState = {
        maintenance_mode: data?.maintenance_mode === true,
        maintenance_message: data?.maintenance_message ?? null,
      };
      serverCache.set(MAINTENANCE_CACHE_KEY, next, MAINTENANCE_CACHE_TTL_MS);
      lastKnownMaintenance = { state: next, fetchedAt: Date.now() };
      return next;
    } finally {
      maintenanceInFlight = null;
    }
  })();
  return maintenanceInFlight;
}

export async function blockApiV2IfMaintenance(): Promise<NextResponse | null> {
  let maintenanceState = serverCache.get<MaintenanceState>(MAINTENANCE_CACHE_KEY);

  if (!maintenanceState) {
    // Serve stale state immediately and refresh in background (prevents stampedes)
    if (
      lastKnownMaintenance &&
      Date.now() - lastKnownMaintenance.fetchedAt < MAINTENANCE_STALE_TTL_MS
    ) {
      maintenanceState = lastKnownMaintenance.state;
      void refreshMaintenanceState();
    } else {
      maintenanceState = (await refreshMaintenanceState()) ?? undefined;
    }

    if (!maintenanceState) {
      return NextResponse.json(
        {
          error: 'Server configuration unavailable',
          message: 'Unable to verify Glenn maintenance status.',
        },
        { status: 503 },
      );
    }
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
