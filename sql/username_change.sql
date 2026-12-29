-- =============================================================================
-- Glenn Username Editing (Direct-to-DB, 14-Day Cooldown, Atomic & Race-Safe)
-- Run in Supabase SQL Editor. Idempotent.
-- =============================================================================

-- 1. Track last username change timestamp on sensitive_userdata.
alter table public.sensitive_userdata
  add column if not exists username_updated_at timestamptz null;

-- 2. Enforce case-insensitive uniqueness safely (skips with a notice if legacy
--    duplicate-case usernames already exist so this script stays safe to run).
do $$
begin
  create unique index if not exists idx_sensitive_userdata_username_lower
    on public.sensitive_userdata (lower(btrim(username)))
    where username is not null and btrim(username) <> '';
exception
  when unique_violation then
    raise notice 'Skipped idx_sensitive_userdata_username_lower because existing rows have duplicate case-insensitive usernames. Clean duplicates and re-run to enforce uniqueness at the index level.';
end $$;

-- 3. Block direct PostgREST client updates to username / username_updated_at
--    so the 14-day cooldown cannot be bypassed outside the RPC.
--    Server-side service_role and SQL editor (postgres) remain unrestricted.
create or replace function public.protect_sensitive_userdata_username()
returns trigger
language plpgsql
as $$
begin
  if (new.username is distinct from old.username)
     or (new.username_updated_at is distinct from old.username_updated_at) then
    if coalesce(current_setting('glenn.allow_username_change', true), '') = '1' then
      return new;
    end if;

    if current_user in ('postgres', 'supabase_admin', 'service_role')
       or coalesce(current_setting('request.jwt.claim.role', true), '') = 'service_role' then
      return new;
    end if;

    raise exception 'Username can only be changed via change_username RPC.';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_protect_sensitive_userdata_username
  on public.sensitive_userdata;

create trigger trg_protect_sensitive_userdata_username
  before update on public.sensitive_userdata
  for each row
  execute function public.protect_sensitive_userdata_username();

-- 4. Atomic direct-to-DB RPC with auth.uid() binding, format/reserved checks,
--    14-day cooldown enforcement, and advisory lock against concurrent claims.
create or replace function public.change_username(p_new_username text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_now timestamptz := timezone('utc'::text, now());
  v_clean text;
  v_current text;
  v_last_updated timestamptz;
  v_next_allowed timestamptz;
  v_reserved text[] := array[
    'admin', 'administrator', 'support', 'glenn', 'glennesports',
    'official', 'moderator', 'mod', 'system', 'root', 'me', 'dmme',
    'here', 'everyone', 'null', 'undefined', 'api', 'settings',
    'help', 'about', 'terms', 'privacy', 'security', 'billing',
    'wallet', 'staff', 'team', 'bot'
  ];
begin
  if v_user_id is null then
    return jsonb_build_object(
      'ok', false,
      'code', 'unauthorized',
      'message', 'Please sign in to change your username.'
    );
  end if;

  -- Strip leading @ symbols, trim whitespace, and normalize to lowercase.
  v_clean := lower(regexp_replace(btrim(coalesce(p_new_username, '')), '^@+', ''));

  -- Fetch & lock caller row first so no-op saves never trigger reserved/cooldown errors.
  select username, username_updated_at
    into v_current, v_last_updated
    from public.sensitive_userdata
   where id = v_user_id
   for update;

  if not found then
    return jsonb_build_object(
      'ok', false,
      'code', 'not_found',
      'message', 'Profile not found.'
    );
  end if;

  -- No-op if unchanged (case-insensitive).
  if lower(btrim(coalesce(v_current, ''))) = v_clean then
    return jsonb_build_object(
      'ok', true,
      'changed', false,
      'username', v_current,
      'username_updated_at', v_last_updated,
      'next_allowed_at', case
        when v_last_updated is not null then v_last_updated + interval '14 days'
        else null
      end
    );
  end if;

  -- Format validation (matches @mention pattern: letters, digits, dot, underscore).
  if char_length(v_clean) < 3 or char_length(v_clean) > 24 then
    return jsonb_build_object(
      'ok', false,
      'code', 'invalid',
      'message', 'Username must be between 3 and 24 characters.'
    );
  end if;

  if v_clean !~ '^[a-z0-9._]+$' then
    return jsonb_build_object(
      'ok', false,
      'code', 'invalid',
      'message', 'Use only letters, numbers, dots (.), and underscores (_).'
    );
  end if;

  if left(v_clean, 1) in ('.', '_')
     or right(v_clean, 1) in ('.', '_')
     or position('..' in v_clean) > 0 then
    return jsonb_build_object(
      'ok', false,
      'code', 'invalid',
      'message', 'Username cannot start/end with . or _ or contain consecutive dots.'
    );
  end if;

  if v_clean = any(v_reserved) then
    return jsonb_build_object(
      'ok', false,
      'code', 'reserved',
      'message', 'That username is reserved.'
    );
  end if;

  -- Enforce strict 14-day cooldown using server time.
  if v_last_updated is not null then
    v_next_allowed := v_last_updated + interval '14 days';
    if v_next_allowed > v_now then
      return jsonb_build_object(
        'ok', false,
        'code', 'cooldown',
        'message', 'You can change your username again on ' || to_char(v_next_allowed, 'DD Mon YYYY') || '.',
        'username_updated_at', v_last_updated,
        'next_allowed_at', v_next_allowed
      );
    end if;
  end if;

  -- Serialize concurrent claims for the exact same handle.
  perform pg_advisory_xact_lock(hashtext('glenn_username:' || v_clean));

  if exists (
    select 1
      from public.sensitive_userdata
     where lower(btrim(username)) = v_clean
       and id <> v_user_id
  ) then
    return jsonb_build_object(
      'ok', false,
      'code', 'taken',
      'message', 'That username is already taken.'
    );
  end if;

  -- Authorize this transaction for the protection trigger and update atomically.
  perform set_config('glenn.allow_username_change', '1', true);

  update public.sensitive_userdata
     set username = v_clean,
         username_updated_at = v_now,
         updated_at = v_now
   where id = v_user_id;

  return jsonb_build_object(
    'ok', true,
    'changed', true,
    'username', v_clean,
    'username_updated_at', v_now,
    'next_allowed_at', v_now + interval '14 days'
  );
exception
  when unique_violation then
    return jsonb_build_object(
      'ok', false,
      'code', 'taken',
      'message', 'That username is already taken.'
    );
end;
$$;

revoke all on function public.change_username(text) from public;
grant execute on function public.change_username(text) to authenticated;

-- 5. Lightweight direct-to-DB availability check (no LIKE wildcard bug, leaks no PII).
create or replace function public.check_username_available(p_username text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_clean text := lower(regexp_replace(btrim(coalesce(p_username, '')), '^@+', ''));
  v_reserved text[] := array[
    'admin', 'administrator', 'support', 'glenn', 'glennesports',
    'official', 'moderator', 'mod', 'system', 'root', 'me', 'dmme',
    'here', 'everyone', 'null', 'undefined', 'api', 'settings',
    'help', 'about', 'terms', 'privacy', 'security', 'billing',
    'wallet', 'staff', 'team', 'bot'
  ];
begin
  if char_length(v_clean) < 3 or char_length(v_clean) > 24
     or v_clean !~ '^[a-z0-9._]+$'
     or left(v_clean, 1) in ('.', '_')
     or right(v_clean, 1) in ('.', '_')
     or position('..' in v_clean) > 0 then
    return jsonb_build_object('available', false, 'reason', 'invalid');
  end if;

  if v_clean = any(v_reserved) then
    return jsonb_build_object('available', false, 'reason', 'reserved');
  end if;

  if exists (
    select 1
      from public.sensitive_userdata
     where lower(btrim(username)) = v_clean
       and (v_user_id is null or id <> v_user_id)
  ) then
    return jsonb_build_object('available', false, 'reason', 'taken');
  end if;

  return jsonb_build_object('available', true, 'reason', null);
end;
$$;

revoke all on function public.check_username_available(text) from public;
grant execute on function public.check_username_available(text) to authenticated;
