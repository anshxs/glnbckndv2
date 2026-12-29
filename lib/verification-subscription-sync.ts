import { serverCache } from '@/lib/server-cache';
import { supabaseAdmin } from '@/lib/supabase';
import {
  PLAN_BY_ID,
  PlayApiError,
  SubscriptionDbStatus,
  VerificationPlanSpec,
  VerificationTierId,
  acknowledgePlaySubscription,
  fetchPlaySubscriptionV2,
  getGooglePlayAccessToken,
  mapPlayStateToDbStatus,
  pickAuthoritativeLineItem,
  resolvePlanByProductId,
} from '@/lib/verification-plans';

export type EntityType = 'org' | 'group' | 'channel';

export interface SubscriptionRow {
  user_id: string;
  tier: VerificationTierId;
  billing_cycle: 'monthly' | 'yearly';
  status: SubscriptionDbStatus;
  play_product_id: string;
  play_purchase_token: string;
  play_order_id: string | null;
  linked_purchase_token?: string | null;
  base_plan_id?: string | null;
  acknowledgement_state?: string | null;
  play_subscription_state?: string | null;
  expires_at: string;
  auto_renewing: boolean;
  granted_profile_tick: boolean;
  canceled_at?: string | null;
  last_play_sync_at?: string | null;
  last_rtdn_at?: string | null;
  is_test_purchase?: boolean;
}

export interface VerifiedEntityRow {
  user_id: string;
  entity_type: EntityType;
  entity_id: string;
  granted_by_sub: boolean;
  created_at?: string;
}

export const PLAY_PACKAGE_NAME =
  process.env.GOOGLE_PLAY_PACKAGE_NAME || 'com.absolute.glenn';

export function isSubscriptionCurrentlyActive(sub: SubscriptionRow | null): boolean {
  if (!sub) return false;
  if (sub.status !== 'active' && sub.status !== 'grace' && sub.status !== 'canceled') {
    return false;
  }
  const expMs = new Date(sub.expires_at).getTime();
  return Number.isFinite(expMs) && expMs > Date.now();
}

export function invalidateVerificationCaches(): void {
  serverCache.invalidate('channels:discover_public_v2');
  serverCache.invalidate('explore:shared_v1');
  serverCache.invalidatePrefix('users:suggested_v1:');
  serverCache.invalidatePrefix('users:search_v1:');
}

export async function clearEntityBadge(
  entityType: EntityType,
  entityId: string,
): Promise<void> {
  if (entityType === 'org') {
    await supabaseAdmin
      .from('organizations')
      .update({ is_verified: false })
      .eq('id', entityId);
  } else if (entityType === 'group') {
    await supabaseAdmin
      .from('chat_groups')
      .update({ is_whitetick: false })
      .eq('id', entityId);
  } else {
    await supabaseAdmin
      .from('channels')
      .update({ is_verified: false })
      .eq('id', entityId);
  }
}

export async function revokeSubscriptionBenefits(
  userId: string,
  sub: SubscriptionRow,
  nextStatus: 'expired' | 'on_hold' | 'paused' = 'expired',
  extraFields: Record<string, unknown> = {},
): Promise<void> {
  const nowIso = new Date().toISOString();

  const { error: subErr } = await supabaseAdmin
    .from('user_verification_subscriptions')
    .update({
      status: nextStatus,
      auto_renewing: false,
      updated_at: nowIso,
      ...extraFields,
    })
    .eq('user_id', userId);
  if (subErr) {
    throw new Error(`Failed to update subscription status: ${subErr.message}`);
  }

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
  const { error: profErr } = await supabaseAdmin
    .from('sensitive_userdata')
    .update(profilePatch)
    .eq('id', userId);
  if (profErr) {
    throw new Error(`Failed to revoke profile perks: ${profErr.message}`);
  }

  // Revoke only entity badges specifically granted by this subscription
  const { data: grantedRows } = await supabaseAdmin
    .from('user_subscription_verified_entities')
    .select('entity_type, entity_id, granted_by_sub')
    .eq('user_id', userId);

  for (const row of (grantedRows ?? []) as VerifiedEntityRow[]) {
    if (row.granted_by_sub === true) {
      await clearEntityBadge(row.entity_type, String(row.entity_id));
    }
  }

  await supabaseAdmin
    .from('user_subscription_verified_entities')
    .delete()
    .eq('user_id', userId);

  invalidateVerificationCaches();
}

export async function trimExcessVerifiedEntities(
  userId: string,
  plan: VerificationPlanSpec,
): Promise<void> {
  const { data: rows } = await supabaseAdmin
    .from('user_subscription_verified_entities')
    .select('entity_type, entity_id, granted_by_sub, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });

  const grouped: Record<EntityType, VerifiedEntityRow[]> = {
    org: [],
    group: [],
    channel: [],
  };
  for (const r of (rows ?? []) as VerifiedEntityRow[]) {
    if (grouped[r.entity_type]) grouped[r.entity_type].push(r);
  }

  const limits: Record<EntityType, number> = {
    org: plan.maxOrgs,
    group: plan.maxGroups,
    channel: plan.maxChannels,
  };

  for (const type of ['org', 'group', 'channel'] as EntityType[]) {
    const overflow = grouped[type].slice(limits[type]);
    for (const row of overflow) {
      if (row.granted_by_sub === true) {
        await clearEntityBadge(type, String(row.entity_id));
      }
      await supabaseAdmin
        .from('user_subscription_verified_entities')
        .delete()
        .eq('user_id', userId)
        .eq('entity_type', type)
        .eq('entity_id', row.entity_id);
    }
  }
}

export class SubscriptionSyncError extends Error {
  constructor(
    message: string,
    public readonly status: number = 400,
    public readonly code: string = 'sync_failed',
  ) {
    super(message);
    this.name = 'SubscriptionSyncError';
  }
}

export interface SyncPlayResult {
  active: boolean;
  tier: VerificationTierId;
  billingCycle: 'monthly' | 'yearly';
  status: SubscriptionDbStatus;
  productId: string;
  expiresAt: string;
  autoRenewing: boolean;
  revoked: boolean;
}

/**
 * Authoritative Google Play V2 verification + benefit activation/revocation.
 * NEVER trusts client-supplied productId or tier; always derives from Play lineItems.
 */
export async function syncSubscriptionFromPlay(args: {
  userId: string;
  purchaseToken: string;
  fallbackOrderId?: string | null;
  requireActive?: boolean;
  rtdnTimestampIso?: string | null;
}): Promise<SyncPlayResult> {
  const { userId, purchaseToken } = args;
  const serviceAccountJson = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
  if (!serviceAccountJson) {
    throw new SubscriptionSyncError(
      'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON is not configured on backend.',
      503,
      'missing_config',
    );
  }

  // Replay guard: token cannot be stolen by another user
  const { data: existingTokenRow } = await supabaseAdmin
    .from('user_verification_subscriptions')
    .select('user_id')
    .eq('play_purchase_token', purchaseToken)
    .maybeSingle();

  if (existingTokenRow && String(existingTokenRow.user_id) !== userId) {
    throw new SubscriptionSyncError(
      'This subscription belongs to another account.',
      409,
      'token_claimed',
    );
  }

  const accessToken = await getGooglePlayAccessToken(serviceAccountJson);
  const playData = await fetchPlaySubscriptionV2({
    accessToken,
    packageName: PLAY_PACKAGE_NAME,
    purchaseToken,
  });

  // Account binding check when Google Play has obfuscatedExternalAccountId
  const extUid = playData.externalAccountIdentifiers?.obfuscatedExternalAccountId;
  if (extUid && extUid !== userId) {
    throw new SubscriptionSyncError(
      'This subscription belongs to a different Glenn account.',
      403,
      'account_mismatch',
    );
  }

  // Linked token guard (plan upgrade/downgrade chain)
  const linkedToken = playData.linkedPurchaseToken?.trim() || null;
  if (linkedToken) {
    const { data: linkedRow } = await supabaseAdmin
      .from('user_verification_subscriptions')
      .select('user_id')
      .eq('play_purchase_token', linkedToken)
      .maybeSingle();
    if (linkedRow && String(linkedRow.user_id) !== userId) {
      throw new SubscriptionSyncError(
        'Linked subscription belongs to another account.',
        409,
        'linked_token_claimed',
      );
    }
  }

  const lineItem = pickAuthoritativeLineItem(playData);
  const authoritativeProductId = lineItem?.productId?.trim() || '';
  const resolved = resolvePlanByProductId(authoritativeProductId);
  if (!resolved) {
    throw new SubscriptionSyncError(
      `Unsupported Play subscription product: ${authoritativeProductId || 'unknown'}.`,
      400,
      'unknown_product',
    );
  }

  const playState = playData.subscriptionState || 'SUBSCRIPTION_STATE_UNSPECIFIED';
  const dbStatus = mapPlayStateToDbStatus(playState);
  const expiresAtIso = lineItem?.expiryTime || new Date(0).toISOString();
  const expiresAtMs = new Date(expiresAtIso).getTime();
  const isActiveState =
    dbStatus === 'active' || dbStatus === 'grace' || dbStatus === 'canceled';
  const isActive =
    isActiveState && Number.isFinite(expiresAtMs) && expiresAtMs > Date.now();
  const autoRenewing =
    lineItem?.autoRenewingPlan?.autoRenewEnabled === true &&
    (dbStatus === 'active' || dbStatus === 'grace');
  const nowIso = new Date().toISOString();

  const [{ data: existingSub }, { data: userRow }] = await Promise.all([
    supabaseAdmin
      .from('user_verification_subscriptions')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle(),
    supabaseAdmin
      .from('sensitive_userdata')
      .select('is_bluetick, is_creator')
      .eq('id', userId)
      .maybeSingle(),
  ]);

  if (!isActive) {
    if (args.requireActive) {
      throw new SubscriptionSyncError(
        'This Google Play subscription is pending or expired.',
        400,
        'inactive',
      );
    }
    const revokeStatus: 'expired' | 'on_hold' | 'paused' =
      dbStatus === 'on_hold'
        ? 'on_hold'
        : dbStatus === 'paused'
          ? 'paused'
          : 'expired';

    if (existingSub) {
      await revokeSubscriptionBenefits(
        userId,
        existingSub as SubscriptionRow,
        revokeStatus,
        {
          play_product_id: authoritativeProductId,
          play_purchase_token: purchaseToken,
          play_order_id: playData.latestOrderId || args.fallbackOrderId || null,
          linked_purchase_token: linkedToken,
          base_plan_id: lineItem?.offerDetails?.basePlanId || null,
          acknowledgement_state: playData.acknowledgementState || null,
          play_subscription_state: playState,
          expires_at: expiresAtIso,
          last_play_sync_at: nowIso,
          ...(args.rtdnTimestampIso ? { last_rtdn_at: args.rtdnTimestampIso } : {}),
        },
      );
    }

    return {
      active: false,
      tier: resolved.plan.id,
      billingCycle: resolved.billingCycle,
      status: revokeStatus,
      productId: authoritativeProductId,
      expiresAt: expiresAtIso,
      autoRenewing: false,
      revoked: true,
    };
  }

  // Acknowledge BEFORE activating in DB so failed acks surface for retry (avoids 3-day auto-refund).
  let ackState = playData.acknowledgementState || null;
  if (ackState === 'ACKNOWLEDGEMENT_STATE_PENDING') {
    await acknowledgePlaySubscription({
      accessToken,
      packageName: PLAY_PACKAGE_NAME,
      productId: authoritativeProductId,
      purchaseToken,
    });
    ackState = 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED';
  }

  // Only mark granted_profile_tick=true if sub itself turned it on (never strip Creator/admin ticks).
  const grantedProfileTick =
    existingSub?.granted_profile_tick === true ||
    (userRow?.is_bluetick !== true && userRow?.is_creator !== true);

  const canceledAt =
    playData.canceledStateContext?.userInitiatedCancellation?.cancelTime ||
    (dbStatus === 'canceled' ? existingSub?.canceled_at || nowIso : null);

  const { error: upsertErr } = await supabaseAdmin
    .from('user_verification_subscriptions')
    .upsert(
      {
        user_id: userId,
        tier: resolved.plan.id,
        billing_cycle: resolved.billingCycle,
        status: dbStatus,
        play_product_id: authoritativeProductId,
        play_purchase_token: purchaseToken,
        play_order_id: playData.latestOrderId || args.fallbackOrderId || null,
        linked_purchase_token: linkedToken,
        base_plan_id: lineItem?.offerDetails?.basePlanId || null,
        acknowledgement_state: ackState,
        play_subscription_state: playState,
        expires_at: expiresAtIso,
        auto_renewing: autoRenewing,
        granted_profile_tick: grantedProfileTick,
        canceled_at: canceledAt,
        last_play_sync_at: nowIso,
        ...(args.rtdnTimestampIso ? { last_rtdn_at: args.rtdnTimestampIso } : {}),
        is_test_purchase: playData.testPurchase != null,
        updated_at: nowIso,
      },
      { onConflict: 'user_id' },
    );

  if (upsertErr) {
    throw new SubscriptionSyncError(
      `Failed to save subscription: ${upsertErr.message}`,
      500,
      'db_error',
    );
  }

  const { error: profErr } = await supabaseAdmin
    .from('sensitive_userdata')
    .update({
      is_bluetick: true,
      verification_priority: resolved.plan.priorityLevel,
    })
    .eq('id', userId);
  if (profErr) {
    throw new SubscriptionSyncError(
      `Failed to activate profile benefits: ${profErr.message}`,
      500,
      'db_error',
    );
  }

  // Downgrade guard: trim any entity badges beyond the new plan's slot limits.
  await trimExcessVerifiedEntities(userId, resolved.plan);
  invalidateVerificationCaches();

  return {
    active: true,
    tier: resolved.plan.id,
    billingCycle: resolved.billingCycle,
    status: dbStatus,
    productId: authoritativeProductId,
    expiresAt: expiresAtIso,
    autoRenewing,
    revoked: false,
  };
}

const FORTY_EIGHT_HOURS_MS = 48 * 60 * 60 * 1000;
const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;

/**
 * Safely reconciles a subscription row against Google Play BEFORE revoking,
 * preventing active auto-renewals from losing their blue tick on GET/cron.
 */
export async function reconcileUserSubscription(
  userId: string,
  sub: SubscriptionRow,
  options: { forcePlayCheck?: boolean } = {},
): Promise<{ sub: SubscriptionRow; active: boolean; action: 'none' | 'renewed' | 'revoked' }> {
  const currentlyActive = isSubscriptionCurrentlyActive(sub);
  const lastSyncMs = sub.last_play_sync_at
    ? new Date(sub.last_play_sync_at).getTime()
    : 0;
  const syncIsStale = Date.now() - lastSyncMs > TWELVE_HOURS_MS;

  const shouldCheckPlay =
    Boolean(sub.play_purchase_token) &&
    Boolean(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) &&
    (options.forcePlayCheck === true ||
      (!currentlyActive && sub.status !== 'expired') ||
      (currentlyActive && syncIsStale));

  if (!shouldCheckPlay) {
    // Only revoke without Play confirmation if well past expiry (>48h) or unconfigured.
    if (!currentlyActive && sub.status !== 'expired') {
      const expMs = new Date(sub.expires_at).getTime();
      if (
        !process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON ||
        Date.now() - expMs > FORTY_EIGHT_HOURS_MS
      ) {
        await revokeSubscriptionBenefits(userId, sub, 'expired');
        return {
          sub: { ...sub, status: 'expired', auto_renewing: false },
          active: false,
          action: 'revoked',
        };
      }
    }
    return { sub, active: currentlyActive, action: 'none' };
  }

  try {
    const synced = await syncSubscriptionFromPlay({
      userId,
      purchaseToken: sub.play_purchase_token,
      fallbackOrderId: sub.play_order_id,
      requireActive: false,
    });
    const nextSub: SubscriptionRow = {
      ...sub,
      tier: synced.tier,
      billing_cycle: synced.billingCycle,
      status: synced.status,
      play_product_id: synced.productId,
      expires_at: synced.expiresAt,
      auto_renewing: synced.autoRenewing,
      last_play_sync_at: new Date().toISOString(),
    };
    return {
      sub: nextSub,
      active: synced.active,
      action: synced.revoked
        ? 'revoked'
        : synced.active && !currentlyActive
          ? 'renewed'
          : 'none',
    };
  } catch (err) {
    // If Play permanently says token is invalid/gone (404 / 410), revoke cleanly.
    if (err instanceof PlayApiError && (err.status === 404 || err.status === 410)) {
      await revokeSubscriptionBenefits(userId, sub, 'expired');
      return {
        sub: { ...sub, status: 'expired', auto_renewing: false },
        active: false,
        action: 'revoked',
      };
    }
    // Transient Play outage — avoid falsely stripping an active auto-renewal
    // unless expiry passed more than 48 hours ago.
    const expMs = new Date(sub.expires_at).getTime();
    if (!currentlyActive && sub.status !== 'expired' && Date.now() - expMs > FORTY_EIGHT_HOURS_MS) {
      await revokeSubscriptionBenefits(userId, sub, 'expired');
      return {
        sub: { ...sub, status: 'expired', auto_renewing: false },
        active: false,
        action: 'revoked',
      };
    }
    return { sub, active: currentlyActive, action: 'none' };
  }
}

export function planForTier(tier: VerificationTierId): VerificationPlanSpec {
  return PLAN_BY_ID[tier];
}
