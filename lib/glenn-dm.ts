import { supabaseAdmin } from '@/lib/supabase';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DM_INSERT_BATCH_SIZE = 100;

export async function resolveGlennSenderId(): Promise<string | null> {
  const envIds = (process.env.OFFICIAL_GLENN_USER_IDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => UUID_REGEX.test(s));

  if (envIds.length > 0) {
    const { data } = await supabaseAdmin
      .from('sensitive_userdata')
      .select('id')
      .eq('id', envIds[0])
      .maybeSingle();
    if (data?.id) return String(data.id);
  }

  const { data } = await supabaseAdmin
    .from('sensitive_userdata')
    .select('id, username')
    .ilike('username', 'glenn')
    .limit(5);

  const exact = (data ?? []).find(
    (r) => String(r.username ?? '').trim().toLowerCase() === 'glenn',
  );
  return exact?.id ? String(exact.id) : null;
}

export async function sendDirectMessagesFromGlenn(
  recipientIds: string[],
  text: string,
): Promise<number> {
  const cleanText = text.trim().slice(0, 2000);
  if (recipientIds.length === 0 || !cleanText) return 0;

  const senderId = await resolveGlennSenderId();
  if (!senderId) {
    console.warn('[glenn-dm] @glenn sender account not found; skipping DM.');
    return 0;
  }

  // Skip users who blocked or were blocked by @glenn, plus self.
  const blockedIds = new Set<string>();
  try {
    const { data: blocks } = await supabaseAdmin
      .from('blocked_users')
      .select('blocker_id, blocked_id')
      .or(`blocker_id.eq.${senderId},blocked_id.eq.${senderId}`);
    for (const row of blocks ?? []) {
      if (row.blocker_id === senderId && row.blocked_id) {
        blockedIds.add(String(row.blocked_id));
      } else if (row.blocked_id === senderId && row.blocker_id) {
        blockedIds.add(String(row.blocker_id));
      }
    }
  } catch {
    // Non-fatal fallback
  }

  const targets = Array.from(new Set(recipientIds)).filter(
    (uid) => uid && UUID_REGEX.test(uid) && uid !== senderId && !blockedIds.has(uid),
  );
  if (targets.length === 0) return 0;

  let sent = 0;
  for (let i = 0; i < targets.length; i += DM_INSERT_BATCH_SIZE) {
    const batch = targets.slice(i, i + DM_INSERT_BATCH_SIZE);
    const rows = batch.map((receiverId) => ({
      sender_id: senderId,
      receiver_id: receiverId,
      text: cleanText,
      media_urls: null,
      giphy_urls: null,
      meme_sound: null,
      deleted_for_sender: false,
      deleted_for_receiver: false,
    }));
    const { error } = await supabaseAdmin.from('directmsgs').insert(rows);
    if (error) {
      console.error('[glenn-dm] Failed to insert directmsgs batch:', error);
    } else {
      sent += batch.length;
    }
  }
  return sent;
}
