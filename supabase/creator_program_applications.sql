create table if not exists public.creator_program_applications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  followers_count integer not null default 0,
  verified_views_30d integer not null default 0,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);

create index if not exists idx_creator_program_applications_user_created
  on public.creator_program_applications (user_id, created_at desc);

alter table public.creator_program_applications enable row level security;

create policy "Users can view their own creator applications"
  on public.creator_program_applications
  for select
  using (auth.uid() = user_id);

alter table public.sensitive_userdata
  add column if not exists is_creator boolean not null default false,
  add column if not exists creator_joined_at timestamptz,
  add column if not exists creator_total_gems_earned integer not null default 0,
  add column if not exists creator_last_paid_views integer not null default 0,
  add column if not exists creator_last_payout_at timestamptz;

create table if not exists public.creator_revenue_payouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  payout_date date not null,
  verified_views_delta integer not null default 0,
  total_views_snapshot integer not null default 0,
  engagement_rate numeric(6,4) not null default 0,
  gems_awarded integer not null default 0,
  created_at timestamptz not null default now(),
  unique (user_id, payout_date)
);

create index if not exists idx_creator_revenue_payouts_user_date
  on public.creator_revenue_payouts (user_id, payout_date desc);

alter table public.creator_revenue_payouts enable row level security;

create policy "Users can view their own creator payouts"
  on public.creator_revenue_payouts
  for select
  using (auth.uid() = user_id);

-- Nightly 12:00 AM IST (18:30 UTC) creator revenue payout function & Supabase pg_cron job
create extension if not exists pg_cron with schema extensions;

create or replace function public.run_nightly_creator_revenue_payout()
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_payout_date date := (now() at time zone 'Asia/Kolkata')::date;
  v_creator record;
  v_total_views integer;
  v_total_likes integer;
  v_total_shares integer;
  v_total_saves integer;
  v_unpaid_views integer;
  v_engagement_rate numeric;
  v_multiplier numeric;
  v_gems integer;
  v_inserted_id uuid;
begin
  for v_creator in
    select id, coalesce(creator_last_paid_views, 0) as last_paid_views
    from public.sensitive_userdata
    where is_creator = true
  loop
    select
      coalesce(sum(sv.like_count), 0)::integer,
      coalesce(sum(sv.share_count), 0)::integer,
      coalesce(sum(sv.save_count), 0)::integer
    into v_total_likes, v_total_shares, v_total_saves
    from public.sparks_videos sv
    where sv.creator_id = v_creator.id
      and sv.status = 'active'
      and sv.moderation_status = 'approved';

    select count(distinct (v.video_id::text || ':' || v.user_id::text))::integer
    into v_total_views
    from public.sparks_video_views v
    join public.sparks_videos sv on sv.id = v.video_id
    where sv.creator_id = v_creator.id
      and sv.status = 'active'
      and sv.moderation_status = 'approved'
      and v.user_id <> v_creator.id
      and (v.watched_ms >= 3000 or v.completed = true);

    v_unpaid_views := greatest(0, v_total_views - v_creator.last_paid_views);

    if v_unpaid_views > 0 and v_total_views > 0 then
      v_engagement_rate :=
        (v_total_likes + v_total_shares * 2 + v_total_saves * 2)::numeric
        / greatest(1, v_total_views)::numeric;
      v_multiplier := 1.0 + least(0.5, v_engagement_rate * 2.5);
      v_gems := greatest(0, floor(v_unpaid_views * 0.02 * v_multiplier)::integer);
    else
      v_engagement_rate := 0;
      v_gems := 0;
    end if;

    v_inserted_id := null;
    insert into public.creator_revenue_payouts (
      user_id,
      payout_date,
      verified_views_delta,
      total_views_snapshot,
      engagement_rate,
      gems_awarded
    )
    values (
      v_creator.id,
      v_payout_date,
      v_unpaid_views,
      v_total_views,
      round(v_engagement_rate, 4),
      v_gems
    )
    on conflict (user_id, payout_date) do nothing
    returning id into v_inserted_id;

    if v_inserted_id is not null then
      if v_gems > 0 then
        insert into public.wallets (user_id, balance)
        values (v_creator.id, v_gems)
        on conflict (user_id) do update
          set balance = coalesce(public.wallets.balance, 0) + excluded.balance;
      end if;

      update public.sensitive_userdata
      set
        creator_total_gems_earned = coalesce(creator_total_gems_earned, 0) + v_gems,
        creator_last_paid_views = v_total_views,
        creator_last_payout_at = now()
      where id = v_creator.id;
    end if;
  end loop;
end;
$$;

do $$
declare
  v_job_id bigint;
begin
  select jobid into v_job_id
  from cron.job
  where jobname = 'nightly-creator-revenue-payout'
  limit 1;

  if v_job_id is not null then
    perform cron.unschedule(v_job_id);
  end if;

  perform cron.schedule(
    'nightly-creator-revenue-payout',
    '30 18 * * *',
    $cron$select public.run_nightly_creator_revenue_payout();$cron$
  );
end;
$$;
