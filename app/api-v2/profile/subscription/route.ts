import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { supabaseAdmin } from '@/lib/supabase';
import {
  PLAN_BY_ID,
  VERIFICATION_PLANS,
} from '@/lib/verification-plans';
import {
  EntityType,
  SubscriptionRow,
  SubscriptionSyncError,
  VerifiedEntityRow,
  clearEntityBadge,
  invalidateVerificationCaches,
  isSubscriptionCurrentlyActive,
  reconcileUserSubscription,
  syncSubscriptionFromPlay,
} from '@/lib/verification-subscription-sync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function loadOwnedEntities(userId: string) {
  const [orgsRes, groupsRes, channelMembersRes, channelsOwnedRes] = await Promise.all([
    supabaseAdmin
      .from('organizations')
      .select('id, name, logo_url, is_verified')
      .eq('owner_id', userId)
      .order('created_at', { ascending: false }),
    supabaseAdmin
      .from('chat_groups')
      .select('id, name, avatar_url, is_whitetick')
      .eq('owner_id', userId)
      .order('created_at', { ascending: false }),
    supabaseAdmin
      .from('channel_members')
      .select('channel_id')
      .eq('user_id', userId)
      .eq('role', 'owner'),
    supabaseAdmin
      .from('channels')
      .select('id, name, avatar_url, is_verified')
      .eq('owner_id', userId)
      .order('created_at', { ascending: false }),
  ]);

  const channelMap = new Map<
    string,
    { id: string; name: string; avatar_url: string | null; is_verified: boolean }
  >();
  for (const c of channelsOwnedRes.data ?? []) {
    const id = String(c.id);
    channelMap.set(id, {
      id,
      name: String(c.name ?? 'Channel'),
      avatar_url: c.avatar_url ? String(c.avatar_url) : null,
      is_verified: c.is_verified === true,
    });
  }

  const missingMemberIds = (channelMembersRes.data ?? [])
    .map((r) => String((r as { channel_id: string }).channel_id))
    .filter((id) => id && !channelMap.has(id));

  if (missingMemberIds.length > 0) {
    const { data } = await supabaseAdmin
      .from('channels')
      .select('id, name, avatar_url, is_verified')
      .in('id', missingMemberIds)
      .order('created_at', { ascending: false });
    for (const c of data ?? []) {
      const id = String(c.id);
      channelMap.set(id, {
        id,
        name: String(c.name ?? 'Channel'),
        avatar_url: c.avatar_url ? String(c.avatar_url) : null,
        is_verified: c.is_verified === true,
      });
    }
  }

  return {
    orgs: (orgsRes.data ?? []).map((o) => ({
      id: String(o.id),
      name: String(o.name ?? 'Organization'),
      avatar_url: o.logo_url ? String(o.logo_url) : null,
      is_verified: o.is_verified === true,
    })),
    groups: (groupsRes.data ?? []).map((g) => ({
      id: String(g.id),
      name: String(g.name ?? 'Group'),
      avatar_url: g.avatar_url ? String(g.avatar_url) : null,
      is_verified: g.is_whitetick === true,
    })),
    channels: Array.from(channelMap.values()),
  };
}

export async function GET(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;

  const [{ data: rawSub, error: subErr }, { data: assignedRows }, owned, { data: userRow }] =
    await Promise.all([
      supabaseAdmin
        .from('user_verification_subscriptions')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle(),
      supabaseAdmin
        .from('user_subscription_verified_entities')
        .select('entity_type, entity_id, granted_by_sub')
        .eq('user_id', userId),
      loadOwnedEntities(userId),
      supabaseAdmin
        .from('sensitive_userdata')
        .select('is_bluetick, is_creator')
        .eq('id', userId)
        .maybeSingle(),
    ]);

  if (subErr && subErr.code === '42P01') {
    return NextResponse.json({
      ok: true,
      data: {
        active: false,
        subscription: null,
        isBlueTick: userRow?.is_bluetick === true,
        isCreator: userRow?.is_creator === true,
        plans: VERIFICATION_PLANS,
        assigned: { org: [], group: [], channel: [] },
        owned,
        migrationPending: true,
      },
    });
  }

  let sub = rawSub as SubscriptionRow | null;
  let active = isSubscriptionCurrentlyActive(sub);

  if (sub && sub.status !== 'expired') {
    const reconciled = await reconcileUserSubscription(userId, sub);
    sub = reconciled.sub;
    active = reconciled.active;
  }

  const assigned: Record<EntityType, string[]> = {
    org: [],
    group: [],
    channel: [],
  };
  if (active) {
    for (const r of (assignedRows ?? []) as VerifiedEntityRow[]) {
      if (assigned[r.entity_type]) {
        assigned[r.entity_type].push(String(r.entity_id));
      }
    }
  }

  // Re-fetch is_bluetick only if reconciliation changed state
  let isBlueTick = userRow?.is_bluetick === true;
  if (rawSub && sub && rawSub.status !== sub.status) {
    const { data: refreshed } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('is_bluetick')
      .eq('id', userId)
      .maybeSingle();
    isBlueTick = refreshed?.is_bluetick === true;
  }

  return NextResponse.json({
    ok: true,
    data: {
      active,
      subscription: sub
        ? {
            tier: sub.tier,
            billingCycle: sub.billing_cycle,
            status: sub.status,
            productId: sub.play_product_id,
            expiresAt: sub.expires_at,
            autoRenewing: sub.auto_renewing,
          }
        : null,
      isBlueTick,
      isCreator: userRow?.is_creator === true,
      plans: VERIFICATION_PLANS,
      assigned,
      owned,
    },
  });
}

export async function POST(request: NextRequest) {
  const maintenance = await blockApiV2IfMaintenance();
  if (maintenance) return maintenance;

  const auth = await requireApiV2Auth(request);
  if (auth.response) return auth.response;

  const userId = auth.user.id;
  const body = await readJsonBody<{
    action?: string;
    productId?: string;
    purchaseToken?: string;
    orderId?: string;
    entityType?: EntityType;
    entityId?: string;
    verified?: boolean;
  }>(request);

  const action = body.action?.trim();

  // ── 1. Verify Google Play Subscription & Activate Benefits (Play-authoritative) ──
  if (action === 'verify_purchase') {
    const purchaseToken = body.purchaseToken?.trim() || '';
    if (!purchaseToken) {
      return NextResponse.json(
        { error: 'Invalid subscription', message: 'purchaseToken is required.' },
        { status: 400 },
      );
    }

    try {
      const result = await syncSubscriptionFromPlay({
        userId,
        purchaseToken,
        fallbackOrderId: body.orderId?.trim() || null,
        requireActive: true,
      });

      return NextResponse.json({
        ok: true,
        data: {
          active: result.active,
          tier: result.tier,
          billingCycle: result.billingCycle,
          status: result.status,
          productId: result.productId,
          expiresAt: result.expiresAt,
          autoRenewing: result.autoRenewing,
        },
      });
    } catch (err) {
      if (err instanceof SubscriptionSyncError) {
        return NextResponse.json(
          { error: err.code, message: err.message },
          { status: err.status },
        );
      }
      return NextResponse.json(
        {
          error: 'Play verification error',
          message: err instanceof Error ? err.message : 'Verification failed',
        },
        { status: 500 },
      );
    }
  }

  // ── 2. Assign / Unassign Verified Badge on an Owned Org / Group / Channel ──
  if (action === 'toggle_entity') {
    const entityType = body.entityType;
    const entityId = body.entityId?.trim() || '';
    const verified = body.verified === true;

    if (
      !entityId ||
      (entityType !== 'org' && entityType !== 'group' && entityType !== 'channel')
    ) {
      return NextResponse.json(
        { error: 'Invalid request', message: 'Valid entityType and entityId required.' },
        { status: 400 },
      );
    }

    const { data: rawSub } = await supabaseAdmin
      .from('user_verification_subscriptions')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();

    let sub = rawSub as SubscriptionRow | null;
    if (sub && !isSubscriptionCurrentlyActive(sub) && sub.status !== 'expired') {
      const reconciled = await reconcileUserSubscription(userId, sub);
      sub = reconciled.sub;
    }

    if (!isSubscriptionCurrentlyActive(sub) || !sub) {
      return NextResponse.json(
        { error: 'Subscription required', message: 'Activate a verification plan first.' },
        { status: 403 },
      );
    }

    const plan = PLAN_BY_ID[sub.tier];
    const maxSlots =
      entityType === 'org'
        ? plan.maxOrgs
        : entityType === 'group'
          ? plan.maxGroups
          : plan.maxChannels;

    // Verify ownership
    let currentlyVerified = false;
    if (entityType === 'org') {
      const { data } = await supabaseAdmin
        .from('organizations')
        .select('id, owner_id, is_verified')
        .eq('id', entityId)
        .maybeSingle();
      if (!data || String(data.owner_id) !== userId) {
        return NextResponse.json(
          { error: 'Only the organization owner can verify it.' },
          { status: 403 },
        );
      }
      currentlyVerified = data.is_verified === true;
    } else if (entityType === 'group') {
      const { data } = await supabaseAdmin
        .from('chat_groups')
        .select('id, owner_id, is_whitetick')
        .eq('id', entityId)
        .maybeSingle();
      if (!data || String(data.owner_id) !== userId) {
        return NextResponse.json(
          { error: 'Only the group owner can verify it.' },
          { status: 403 },
        );
      }
      currentlyVerified = data.is_whitetick === true;
    } else {
      const [{ data: mem }, { data: ch }] = await Promise.all([
        supabaseAdmin
          .from('channel_members')
          .select('role')
          .eq('channel_id', entityId)
          .eq('user_id', userId)
          .maybeSingle(),
        supabaseAdmin
          .from('channels')
          .select('id, owner_id, is_verified')
          .eq('id', entityId)
          .maybeSingle(),
      ]);
      const isOwner =
        Boolean(ch) &&
        (String(ch?.owner_id ?? '') === userId || String(mem?.role ?? '') === 'owner');
      if (!isOwner || !ch) {
        return NextResponse.json(
          { error: 'Only the channel owner can verify it.' },
          { status: 403 },
        );
      }
      currentlyVerified = ch.is_verified === true;
    }

    const { data: existingRow } = await supabaseAdmin
      .from('user_subscription_verified_entities')
      .select('user_id, granted_by_sub')
      .eq('user_id', userId)
      .eq('entity_type', entityType)
      .eq('entity_id', entityId)
      .maybeSingle();

    if (verified) {
      if (maxSlots <= 0) {
        return NextResponse.json(
          {
            error: 'Upgrade required',
            message: `Your ${plan.name} plan does not include verified ${entityType}s.`,
          },
          { status: 403 },
        );
      }

      // Never claim ownership over an already staff-verified entity.
      if (currentlyVerified && !existingRow) {
        return NextResponse.json(
          {
            error: 'Already verified',
            message: 'This badge was already granted by Glenn staff.',
          },
          { status: 409 },
        );
      }

      const { data: assignedRows } = await supabaseAdmin
        .from('user_subscription_verified_entities')
        .select('entity_id')
        .eq('user_id', userId)
        .eq('entity_type', entityType);

      const alreadyAssigned = Boolean(existingRow);
      if (!alreadyAssigned && (assignedRows ?? []).length >= maxSlots) {
        return NextResponse.json(
          {
            error: 'Slot limit reached',
            message: `Your ${plan.name} plan allows up to ${maxSlots} verified ${entityType}(s). Unassign one or upgrade to Max.`,
          },
          { status: 400 },
        );
      }

      const grantedBySub = existingRow ? existingRow.granted_by_sub === true : !currentlyVerified;
      const { error: upsertErr } = await supabaseAdmin
        .from('user_subscription_verified_entities')
        .upsert(
          {
            user_id: userId,
            entity_type: entityType,
            entity_id: entityId,
            granted_by_sub: grantedBySub,
          },
          { onConflict: 'user_id,entity_type,entity_id' },
        );
      if (upsertErr) {
        return NextResponse.json(
          { error: 'Failed to assign badge', message: upsertErr.message },
          { status: 500 },
        );
      }

      if (entityType === 'org') {
        await supabaseAdmin.from('organizations').update({ is_verified: true }).eq('id', entityId);
      } else if (entityType === 'group') {
        await supabaseAdmin.from('chat_groups').update({ is_whitetick: true }).eq('id', entityId);
      } else {
        await supabaseAdmin.from('channels').update({ is_verified: true }).eq('id', entityId);
      }

      invalidateVerificationCaches();
      return NextResponse.json({ ok: true, verified: true });
    } else {
      // Never strip a staff-granted badge!
      if (!existingRow || existingRow.granted_by_sub !== true) {
        return NextResponse.json(
          {
            error: 'Cannot remove badge',
            message: 'Only badges granted by your subscription can be removed here.',
          },
          { status: 400 },
        );
      }

      await clearEntityBadge(entityType, entityId);
      await supabaseAdmin
        .from('user_subscription_verified_entities')
        .delete()
        .eq('user_id', userId)
        .eq('entity_type', entityType)
        .eq('entity_id', entityId);

      invalidateVerificationCaches();
      return NextResponse.json({ ok: true, verified: false });
    }
  }

  return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
}
