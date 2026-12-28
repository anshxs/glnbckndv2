import { NextRequest, NextResponse } from 'next/server';

import {
  blockApiV2IfMaintenance,
  readJsonBody,
  requireApiV2Auth,
} from '@/lib/api-v2-guards';
import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';
import {
  PLAN_BY_ID,
  VERIFICATION_PLANS,
  VerificationTierId,
  acknowledgePlaySubscription,
  fetchPlaySubscriptionV2,
  getGooglePlayAccessToken,
  resolvePlanByProductId,
} from '@/lib/verification-plans';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

type EntityType = 'org' | 'group' | 'channel';

interface SubscriptionRow {
  user_id: string;
  tier: VerificationTierId;
  billing_cycle: 'monthly' | 'yearly';
  status: 'active' | 'grace' | 'canceled' | 'expired';
  play_product_id: string;
  play_purchase_token: string;
  play_order_id: string | null;
  expires_at: string;
  auto_renewing: boolean;
  granted_profile_tick: boolean;
}

interface VerifiedEntityRow {
  user_id: string;
  entity_type: EntityType;
  entity_id: string;
  granted_by_sub: boolean;
}

function isSubscriptionCurrentlyActive(sub: SubscriptionRow | null): boolean {
  if (!sub) return false;
  if (sub.status === 'expired') return false;
  const expMs = new Date(sub.expires_at).getTime();
  return Number.isFinite(expMs) && expMs > Date.now();
}

async function revokeExpiredSubscription(userId: string, sub: SubscriptionRow) {
  await supabaseAdmin
    .from('user_verification_subscriptions')
    .update({
      status: 'expired',
      auto_renewing: false,
      updated_at: new Date().toISOString(),
    })
    .eq('user_id', userId);

  // Revert profile priority; only remove is_bluetick if granted by sub & not earned via Creator Program
  const { data: userRow } = await supabaseAdmin
    .from('sensitive_userdata')
    .select('is_creator')
    .eq('id', userId)
    .maybeSingle();

  const profilePatch: Record<string, unknown> = { verification_priority: 0 };
  if (sub.granted_profile_tick && userRow?.is_creator !== true) {
    profilePatch.is_bluetick = false;
  }
  await supabaseAdmin
    .from('sensitive_userdata')
    .update(profilePatch)
    .eq('id', userId);

  // Revoke only entity badges that were specifically granted by this subscription
  const { data: grantedRows } = await supabaseAdmin
    .from('user_subscription_verified_entities')
    .select('entity_type, entity_id, granted_by_sub')
    .eq('user_id', userId);

  const channelRevoked = { touched: false };
  for (const row of (grantedRows ?? []) as VerifiedEntityRow[]) {
    if (!row.granted_by_sub) continue;
    if (row.entity_type === 'org') {
      await supabaseAdmin
        .from('organizations')
        .update({ is_verified: false })
        .eq('id', row.entity_id);
    } else if (row.entity_type === 'group') {
      await supabaseAdmin
        .from('chat_groups')
        .update({ is_whitetick: false })
        .eq('id', row.entity_id);
    } else if (row.entity_type === 'channel') {
      channelRevoked.touched = true;
      await supabaseAdmin
        .from('channels')
        .update({ is_verified: false })
        .eq('id', row.entity_id);
    }
  }

  if (channelRevoked.touched) {
    serverCache.invalidate('channels:discover_public_v2');
  }

  await supabaseAdmin
    .from('user_subscription_verified_entities')
    .delete()
    .eq('user_id', userId);
}

async function loadOwnedEntities(userId: string) {
  const [orgsRes, groupsRes, channelMembersRes] = await Promise.all([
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
  ]);

  const ownedChannelIds = (channelMembersRes.data ?? []).map((r) =>
    String((r as { channel_id: string }).channel_id),
  );
  let channels: Array<{
    id: string;
    name: string;
    avatar_url: string | null;
    is_verified: boolean;
  }> = [];
  if (ownedChannelIds.length > 0) {
    const { data } = await supabaseAdmin
      .from('channels')
      .select('id, name, avatar_url, is_verified')
      .in('id', ownedChannelIds)
      .order('created_at', { ascending: false });
    channels = (data ?? []).map((c) => ({
      id: String(c.id),
      name: String(c.name ?? 'Channel'),
      avatar_url: c.avatar_url ? String(c.avatar_url) : null,
      is_verified: c.is_verified === true,
    }));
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
    channels,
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
    // Migration not yet run — return plans cleanly so UI still works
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

  if (sub && sub.status !== 'expired' && !active) {
    await revokeExpiredSubscription(userId, sub);
    sub = { ...sub, status: 'expired', auto_renewing: false };
    active = false;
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
      isBlueTick: userRow?.is_bluetick === true,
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

  // ── 1. Verify Google Play Subscription & Activate Benefits ──
  if (action === 'verify_purchase') {
    const productId = body.productId?.trim() || '';
    const purchaseToken = body.purchaseToken?.trim() || '';
    const packageName = process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.absolute.glenn';

    const resolved = resolvePlanByProductId(productId);
    if (!resolved || !purchaseToken) {
      return NextResponse.json(
        { error: 'Invalid subscription', message: 'Valid productId and purchaseToken are required.' },
        { status: 400 },
      );
    }

    // Replay check: ensure token isn't claimed by a different user
    const { data: existingToken } = await supabaseAdmin
      .from('user_verification_subscriptions')
      .select('user_id')
      .eq('play_purchase_token', purchaseToken)
      .maybeSingle();

    if (existingToken && existingToken.user_id !== userId) {
      return NextResponse.json(
        { error: 'Token already used', message: 'This subscription belongs to another account.' },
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
      const playData = await fetchPlaySubscriptionV2({
        accessToken,
        packageName,
        purchaseToken,
      });

      const subState = playData.subscriptionState || '';
      const isAllowedState =
        subState === 'SUBSCRIPTION_STATE_ACTIVE' ||
        subState === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' ||
        subState === 'SUBSCRIPTION_STATE_CANCELED';

      const lineItem =
        playData.lineItems?.find((li) => li.productId === productId) ??
        playData.lineItems?.[0];
      const expiresAtIso = lineItem?.expiryTime;
      const expiresAtMs = expiresAtIso ? new Date(expiresAtIso).getTime() : 0;

      if (!isAllowedState || !expiresAtIso || expiresAtMs <= Date.now()) {
        return NextResponse.json(
          {
            error: 'Subscription inactive',
            message: 'This Google Play subscription is pending or expired.',
          },
          { status: 400 },
        );
      }

      const extUid = playData.externalAccountIdentifiers?.obfuscatedExternalAccountId;
      if (extUid && extUid !== userId) {
        return NextResponse.json(
          {
            error: 'Account mismatch',
            message: 'This subscription belongs to a different Glenn account.',
          },
          { status: 403 },
        );
      }

      if (playData.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
        await acknowledgePlaySubscription({
          accessToken,
          packageName,
          productId,
          purchaseToken,
        });
      }

      const [{ data: existingSub }, { data: userRow }] = await Promise.all([
        supabaseAdmin
          .from('user_verification_subscriptions')
          .select('granted_profile_tick')
          .eq('user_id', userId)
          .maybeSingle(),
        supabaseAdmin
          .from('sensitive_userdata')
          .select('is_bluetick, is_creator')
          .eq('id', userId)
          .maybeSingle(),
      ]);

      // Only mark granted_profile_tick=true if sub itself turned it on (never overwrite Creator/admin tick)
      const grantedProfileTick =
        existingSub?.granted_profile_tick === true ||
        (userRow?.is_bluetick !== true && userRow?.is_creator !== true);

      const dbStatus =
        subState === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD'
          ? 'grace'
          : subState === 'SUBSCRIPTION_STATE_CANCELED'
            ? 'canceled'
            : 'active';

      const autoRenewing =
        lineItem?.autoRenewingPlan?.autoRenewEnabled === true &&
        dbStatus === 'active';

      const { error: upsertErr } = await supabaseAdmin
        .from('user_verification_subscriptions')
        .upsert(
          {
            user_id: userId,
            tier: resolved.plan.id,
            billing_cycle: resolved.billingCycle,
            status: dbStatus,
            play_product_id: productId,
            play_purchase_token: purchaseToken,
            play_order_id: playData.latestOrderId || body.orderId?.trim() || null,
            expires_at: expiresAtIso,
            auto_renewing: autoRenewing,
            granted_profile_tick: grantedProfileTick,
            updated_at: new Date().toISOString(),
          },
          { onConflict: 'user_id' },
        );

      if (upsertErr) {
        return NextResponse.json(
          { error: 'Failed to save subscription', message: upsertErr.message },
          { status: 500 },
        );
      }

      await supabaseAdmin
        .from('sensitive_userdata')
        .update({
          is_bluetick: true,
          verification_priority: resolved.plan.priorityLevel,
        })
        .eq('id', userId);

      return NextResponse.json({
        ok: true,
        data: {
          active: true,
          tier: resolved.plan.id,
          billingCycle: resolved.billingCycle,
          status: dbStatus,
          expiresAt: expiresAtIso,
          autoRenewing,
        },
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

    const sub = rawSub as SubscriptionRow | null;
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
        return NextResponse.json({ error: 'Only the organization owner can verify it.' }, { status: 403 });
      }
      currentlyVerified = data.is_verified === true;
    } else if (entityType === 'group') {
      const { data } = await supabaseAdmin
        .from('chat_groups')
        .select('id, owner_id, is_whitetick')
        .eq('id', entityId)
        .maybeSingle();
      if (!data || String(data.owner_id) !== userId) {
        return NextResponse.json({ error: 'Only the group owner can verify it.' }, { status: 403 });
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
          .select('id, is_verified')
          .eq('id', entityId)
          .maybeSingle(),
      ]);
      if (!ch || !mem || String(mem.role) !== 'owner') {
        return NextResponse.json({ error: 'Only the channel owner can verify it.' }, { status: 403 });
      }
      currentlyVerified = ch.is_verified === true;
    }

    if (verified) {
      if (maxSlots <= 0) {
        return NextResponse.json(
          { error: 'Upgrade required', message: `Your ${plan.name} plan does not include verified ${entityType}s.` },
          { status: 403 },
        );
      }

      const { data: assignedRows } = await supabaseAdmin
        .from('user_subscription_verified_entities')
        .select('entity_id')
        .eq('user_id', userId)
        .eq('entity_type', entityType);

      const alreadyAssigned = (assignedRows ?? []).some(
        (r) => String((r as { entity_id: string }).entity_id) === entityId,
      );
      if (!alreadyAssigned && (assignedRows ?? []).length >= maxSlots) {
        return NextResponse.json(
          {
            error: 'Slot limit reached',
            message: `Your ${plan.name} plan allows up to ${maxSlots} verified ${entityType}(s). Unassign one or upgrade to Max.`,
          },
          { status: 400 },
        );
      }

      await supabaseAdmin
        .from('user_subscription_verified_entities')
        .upsert(
          {
            user_id: userId,
            entity_type: entityType,
            entity_id: entityId,
            granted_by_sub: !currentlyVerified || alreadyAssigned,
          },
          { onConflict: 'user_id,entity_type,entity_id' },
        );

      if (entityType === 'org') {
        await supabaseAdmin.from('organizations').update({ is_verified: true }).eq('id', entityId);
      } else if (entityType === 'group') {
        await supabaseAdmin.from('chat_groups').update({ is_whitetick: true }).eq('id', entityId);
      } else {
        await supabaseAdmin.from('channels').update({ is_verified: true }).eq('id', entityId);
        serverCache.invalidate('channels:discover_public_v2');
      }

      return NextResponse.json({ ok: true, verified: true });
    } else {
      const { data: existingRow } = await supabaseAdmin
        .from('user_subscription_verified_entities')
        .select('granted_by_sub')
        .eq('user_id', userId)
        .eq('entity_type', entityType)
        .eq('entity_id', entityId)
        .maybeSingle();

      if (existingRow?.granted_by_sub !== false) {
        if (entityType === 'org') {
          await supabaseAdmin.from('organizations').update({ is_verified: false }).eq('id', entityId);
        } else if (entityType === 'group') {
          await supabaseAdmin.from('chat_groups').update({ is_whitetick: false }).eq('id', entityId);
        } else {
          await supabaseAdmin.from('channels').update({ is_verified: false }).eq('id', entityId);
          serverCache.invalidate('channels:discover_public_v2');
        }
      }

      await supabaseAdmin
        .from('user_subscription_verified_entities')
        .delete()
        .eq('user_id', userId)
        .eq('entity_type', entityType)
        .eq('entity_id', entityId);

      return NextResponse.json({ ok: true, verified: false });
    }
  }

  return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
}
