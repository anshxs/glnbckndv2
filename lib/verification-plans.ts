import crypto from 'node:crypto';

export type VerificationTierId = 'essential' | 'plus' | 'max';
export type BillingCycle = 'monthly' | 'yearly';

export interface VerificationPlanSpec {
  id: VerificationTierId;
  name: string;
  tagline: string;
  monthlyPriceInr: number;
  yearlyPriceInr: number;
  monthlyProductId: string;
  yearlyProductId: string;
  priorityLevel: number;
  maxOrgs: number;
  maxGroups: number;
  maxChannels: number;
  popular: boolean;
  priorityLabel: string;
  supportLabel: string;
}

export const VERIFICATION_PLANS: VerificationPlanSpec[] = [
  {
    id: 'essential',
    name: 'Essential',
    tagline: 'For players building a verified identity',
    monthlyPriceInr: 99,
    yearlyPriceInr: 999,
    monthlyProductId: 'glenn_sub_essential_monthly',
    yearlyProductId: 'glenn_sub_essential_yearly',
    priorityLevel: 1,
    maxOrgs: 0,
    maxGroups: 1,
    maxChannels: 1,
    popular: false,
    priorityLabel: 'Boosted discovery priority',
    supportLabel: 'Priority support & human review before suspension',
  },
  {
    id: 'plus',
    name: 'Plus',
    tagline: 'For creators, leaders & growing communities',
    monthlyPriceInr: 199,
    yearlyPriceInr: 1999,
    monthlyProductId: 'glenn_sub_plus_monthly',
    yearlyProductId: 'glenn_sub_plus_yearly',
    priorityLevel: 2,
    maxOrgs: 1,
    maxGroups: 2,
    maxChannels: 2,
    popular: true,
    priorityLabel: 'Higher discovery priority',
    supportLabel: 'Priority human review & fast appeals',
  },
  {
    id: 'max',
    name: 'Max',
    tagline: 'For esports orgs, hosts & large networks',
    monthlyPriceInr: 399,
    yearlyPriceInr: 3999,
    monthlyProductId: 'glenn_sub_max_monthly',
    yearlyProductId: 'glenn_sub_max_yearly',
    priorityLevel: 3,
    maxOrgs: 3,
    maxGroups: 5,
    maxChannels: 5,
    popular: false,
    priorityLabel: 'Top discovery priority',
    supportLabel: 'Dedicated support & fastest human review',
  },
];

export const PLAN_BY_ID: Record<VerificationTierId, VerificationPlanSpec> = {
  essential: VERIFICATION_PLANS[0],
  plus: VERIFICATION_PLANS[1],
  max: VERIFICATION_PLANS[2],
};

export function resolvePlanByProductId(
  productId: string,
): { plan: VerificationPlanSpec; billingCycle: BillingCycle } | null {
  for (const plan of VERIFICATION_PLANS) {
    if (plan.monthlyProductId === productId) {
      return { plan, billingCycle: 'monthly' };
    }
    if (plan.yearlyProductId === productId) {
      return { plan, billingCycle: 'yearly' };
    }
  }
  return null;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

export async function getGooglePlayAccessToken(
  serviceAccountJson: string,
): Promise<string> {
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

export interface PlaySubscriptionV2Response {
  subscriptionState?: string;
  acknowledgementState?: string;
  latestOrderId?: string;
  externalAccountIdentifiers?: {
    obfuscatedExternalAccountId?: string;
  };
  lineItems?: Array<{
    productId?: string;
    expiryTime?: string;
    autoRenewingPlan?: {
      autoRenewEnabled?: boolean;
    };
  }>;
}

export async function fetchPlaySubscriptionV2(args: {
  accessToken: string;
  packageName: string;
  purchaseToken: string;
}): Promise<PlaySubscriptionV2Response> {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(
    args.packageName,
  )}/purchases/subscriptionsv2/tokens/${encodeURIComponent(args.purchaseToken)}`;

  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${args.accessToken}` },
  });
  if (!res.ok) {
    throw new Error(`Google Play subscription check failed (HTTP ${res.status})`);
  }
  return (await res.json()) as PlaySubscriptionV2Response;
}

export async function acknowledgePlaySubscription(args: {
  accessToken: string;
  packageName: string;
  productId: string;
  purchaseToken: string;
}): Promise<void> {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(
    args.packageName,
  )}/purchases/subscriptions/${encodeURIComponent(
    args.productId,
  )}/tokens/${encodeURIComponent(args.purchaseToken)}:acknowledge`;

  await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${args.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  }).catch(() => {});
}
