import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { getCreatorProgramStatus } from '@/lib/creator-program';
import { supabaseAdmin } from '@/lib/supabase';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  try {
    const auth = await requireApiV2Auth(request);
    if (auth.response) return auth.response;

    const maintenanceResponse = await blockApiV2IfMaintenance();
    if (maintenanceResponse) return maintenanceResponse;

    const status = await getCreatorProgramStatus(auth.user.id);

    if (status.isEnrolled) {
      return NextResponse.json(
        {
          error: 'Already enrolled',
          message: 'You are already enrolled in the Glenn Creator Program.',
        },
        { status: 409 },
      );
    }

    if (status.applicationStatus === 'pending') {
      return NextResponse.json(
        {
          error: 'Application pending',
          message: 'Your Creator Program application is already under review.',
        },
        { status: 409 },
      );
    }

    if (!status.isEligible) {
      return NextResponse.json(
        {
          error: 'Not eligible',
          message: `Requires at least ${status.followersRequired} followers and ${status.viewsRequired} verified views in the past 30 days.`,
        },
        { status: 403 },
      );
    }

    const nowIso = new Date().toISOString();

    const [{ data: inserted, error: insertError }, { error: badgeError }] =
      await Promise.all([
        supabaseAdmin
          .from('creator_program_applications')
          .insert({
            user_id: auth.user.id,
            followers_count: status.followersCount,
            verified_views_30d: status.verifiedViews30d,
            status: 'approved',
            reviewed_at: nowIso,
          })
          .select('id, status, created_at')
          .single(),
        supabaseAdmin
          .from('sensitive_userdata')
          .update({
            is_creator: true,
            creator_joined_at: nowIso,
            is_bluetick: true,
          })
          .eq('id', auth.user.id),
      ]);

    if (insertError) {
      return NextResponse.json(
        {
          error: 'Application failed',
          message: insertError.message,
        },
        { status: 400 },
      );
    }

    if (badgeError) {
      return NextResponse.json(
        {
          error: 'Badge activation failed',
          message: badgeError.message,
        },
        { status: 400 },
      );
    }

    return NextResponse.json({
      apiVersion: 'v2',
      authenticated: true,
      data: {
        ...status,
        isEnrolled: true,
        applicationStatus: inserted.status,
        appliedAt: inserted.created_at,
      },
      userId: auth.user.id,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'Creator Program apply failed',
        message:
          error instanceof Error
            ? error.message
            : 'Unable to submit Creator Program application.',
      },
      { status: 400 },
    );
  }
}
