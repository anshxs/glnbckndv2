import { NextRequest } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase';
import { requireAuth } from '@/lib/auth';
import { jsonSuccess, jsonError, jsonUnauthorized } from '@/lib/api-response';

function cleanOptionalText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function buildSlug(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${base || 'org'}-${suffix}`;
}

/**
 * POST /api/organizations
 * Creates a new organization owned by the authenticated user.
 */
export async function POST(req: NextRequest) {
  let authUser;
  try {
    authUser = await requireAuth(req);
  } catch {
    return jsonUnauthorized('Authentication required to create an organization.');
  }

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return jsonError('Invalid JSON body.', 400);
  }

  const name = cleanOptionalText(body.name, 80);
  const supportContact = cleanOptionalText(body.support_contact, 120);
  if (!name || name.length < 2) {
    return jsonError('Organization name must be at least 2 characters.', 400);
  }
  if (!supportContact) {
    return jsonError('Support contact is required.', 400);
  }

  const logoUrl = cleanOptionalText(body.logo_url, 500);
  const contact = cleanOptionalText(body.contact, 60);
  const description = cleanOptionalText(body.description, 1000);
  const instagramUrl = cleanOptionalText(body.instagram_url, 250);
  const discordUrl = cleanOptionalText(body.discord_url, 250);
  const youtubeUrl = cleanOptionalText(body.youtube_url, 250);
  const websiteUrl = cleanOptionalText(body.website_url, 250);

  const { data: organization, error } = await supabaseAdmin
    .from('organizations')
    .insert({
      name,
      slug: buildSlug(name),
      logo_url: logoUrl,
      contact,
      description,
      support_contact: supportContact,
      instagram_url: instagramUrl,
      discord_url: discordUrl,
      youtube_url: youtubeUrl,
      website_url: websiteUrl,
      owner_id: authUser.id,
      is_verified: false,
    })
    .select(
      'id, name, slug, description, logo_url, banner_url, contact, support_contact, discord_url, instagram_url, youtube_url, website_url, is_verified, owner_id, created_at',
    )
    .single();

  if (error || !organization) {
    return jsonError(
      error?.message || 'Failed to create organization.',
      400,
    );
  }

  return jsonSuccess({ organization }, 201);
}
