-- Sample Verified GFX Designer + Products + Payment QRs
-- Prerequisite: run backend/sql/gfx_artists.sql first!
-- Safe to re-run (idempotent): checks for existing designer, products, and QRs by name/title/label.
--
-- Tip to test owner mode (+ Add Product, Delete, Client Chats, Send QR, Send Protected Design):
--   Uncomment the email lookup below (or paste a real auth.users.id UUID into v_user_id).
--   Use a second account to open Explore -> Designers -> Kairo GFX -> "Chat / Request a Design".

do $$
declare
  v_user_id uuid := null;
  v_designer_id uuid;
begin
  -- Optional: link this sample designer to one of your auth.users accounts:
  -- select id into v_user_id
  -- from auth.users
  -- where email = 'your-designer-account@example.com'
  -- limit 1;

  -- 1. Find or insert the sample designer
  select id into v_designer_id
  from public.designers
  where designer_name = 'Kairo GFX'
  limit 1;

  if v_designer_id is null then
    insert into public.designers (
      user_id,
      designer_name,
      real_name,
      avatar_url,
      description,
      turnaround_hours,
      instagram_url,
      whatsapp_number,
      all_links,
      work_urls,
      is_verified,
      is_active,
      min_price_gems,
      max_price_gems,
      contact_link,
      contact_message
    ) values (
      v_user_id,
      'Kairo GFX',
      'Aarav Sharma',
      'https://picsum.photos/seed/kairo-gfx-avatar/400/400',
      'Esports visual designer crafting high-impact tournament posters, team logos, YouTube thumbnails, and complete stream packages for BGMI, Free Fire, and Valorant teams.',
      12,
      'https://instagram.com/kairogfx.sample',
      '+919876543210',
      jsonb_build_array(
        jsonb_build_object('label', 'Instagram', 'url', 'https://instagram.com/kairogfx.sample'),
        jsonb_build_object('label', 'Behance Portfolio', 'url', 'https://www.behance.net/'),
        jsonb_build_object('label', 'YouTube Showreel', 'url', 'https://www.youtube.com/')
      ),
      jsonb_build_array(
        jsonb_build_object(
          'label', 'BGMI LAN Finals Poster',
          'thumbnail_url', 'https://picsum.photos/seed/kairo-work-1/900/1200'
        ),
        jsonb_build_object(
          'label', 'Apex Wolves Logo',
          'thumbnail_url', 'https://picsum.photos/seed/kairo-work-2/900/900'
        ),
        jsonb_build_object(
          'label', 'Creator Channel Banner',
          'thumbnail_url', 'https://picsum.photos/seed/kairo-work-3/1280/720'
        )
      ),
      true,   -- admin-verified badge
      true,   -- active in Explore
      14900,  -- fallback min price (₹149; overridden automatically by products)
      79900,  -- fallback max price (₹799; overridden automatically by products)
      'https://instagram.com/kairogfx.sample',
      'Hi Kairo GFX, I would like to commission a custom esports design.'
    )
    returning id into v_designer_id;
  elsif v_user_id is not null then
    update public.designers
    set user_id = v_user_id,
        updated_at = timezone('utc'::text, now())
    where id = v_designer_id
      and user_id is null;
  end if;

  -- 2. Sample Products (multi-image arrays for the swipeable gallery bottom sheet)
  if not exists (
    select 1 from public.designer_products
    where designer_id = v_designer_id and title = 'Custom Tournament Poster'
  ) then
    insert into public.designer_products (
      designer_id, title, category, description, price_inr, turnaround_hours, images, is_active, sort_order
    ) values (
      v_designer_id,
      'Custom Tournament Poster',
      'Tournament Poster',
      '4K portrait & story-size tournament announcement poster with prize pool layout, org branding, slots table, and custom 3D lighting. Includes 2 free revisions.',
      249,
      12,
      array[
        'https://picsum.photos/seed/kairo-poster-1/900/1200',
        'https://picsum.photos/seed/kairo-poster-2/900/1200',
        'https://picsum.photos/seed/kairo-poster-3/900/1200'
      ],
      true,
      1
    );
  end if;

  if not exists (
    select 1 from public.designer_products
    where designer_id = v_designer_id and title = 'Esports Team Logo Pack'
  ) then
    insert into public.designer_products (
      designer_id, title, category, description, price_inr, turnaround_hours, images, is_active, sort_order
    ) values (
      v_designer_id,
      'Esports Team Logo Pack',
      'Logo',
      'Original mascot or minimal monogram esports logo delivered in transparent PNG, profile avatar crop, monochrome mark, and dark/light background variants.',
      499,
      24,
      array[
        'https://picsum.photos/seed/kairo-logo-1/900/900',
        'https://picsum.photos/seed/kairo-logo-2/900/900',
        'https://picsum.photos/seed/kairo-logo-3/900/900'
      ],
      true,
      2
    );
  end if;

  if not exists (
    select 1 from public.designer_products
    where designer_id = v_designer_id and title = 'YouTube BGMI / FF Thumbnail'
  ) then
    insert into public.designer_products (
      designer_id, title, category, description, price_inr, turnaround_hours, images, is_active, sort_order
    ) values (
      v_designer_id,
      'YouTube BGMI / FF Thumbnail',
      'Thumbnail',
      'High-CTR 1280x720 montage, clutch, or tournament highlights thumbnail with color grading, glow rim light, and bold readable typography.',
      149,
      6,
      array[
        'https://picsum.photos/seed/kairo-thumb-1/1280/720',
        'https://picsum.photos/seed/kairo-thumb-2/1280/720'
      ],
      true,
      3
    );
  end if;

  if not exists (
    select 1 from public.designer_products
    where designer_id = v_designer_id and title = 'Stream Overlay & Channel Banner'
  ) then
    insert into public.designer_products (
      designer_id, title, category, description, price_inr, turnaround_hours, images, is_active, sort_order
    ) values (
      v_designer_id,
      'Stream Overlay & Channel Banner',
      'Banner',
      'Complete creator branding bundle: YouTube/Kick channel banner, webcam frame, starting/BRB screens, and matching social header.',
      799,
      36,
      array[
        'https://picsum.photos/seed/kairo-banner-1/1280/720',
        'https://picsum.photos/seed/kairo-banner-2/1280/720'
      ],
      true,
      4
    );
  end if;

  -- 3. Sample Payment QRs (used when the designer sends a QR card inside chat)
  if not exists (
    select 1 from public.designer_payment_qrs
    where designer_id = v_designer_id and label = 'Primary GPay'
  ) then
    insert into public.designer_payment_qrs (
      designer_id, label, upi_id, payee_name, qr_image_url, is_default
    ) values (
      v_designer_id,
      'Primary GPay',
      'kairogfx@okaxis',
      'Aarav Sharma',
      'https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=upi%3A%2F%2Fpay%3Fpa%3Dkairogfx%40okaxis%26pn%3DAarav%2520Sharma%26cu%3DINR',
      true
    );
  end if;

  if not exists (
    select 1 from public.designer_payment_qrs
    where designer_id = v_designer_id and label = 'PhonePe Backup'
  ) then
    insert into public.designer_payment_qrs (
      designer_id, label, upi_id, payee_name, qr_image_url, is_default
    ) values (
      v_designer_id,
      'PhonePe Backup',
      'kairogfx@ybl',
      'Aarav Sharma',
      'https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=upi%3A%2F%2Fpay%3Fpa%3Dkairogfx%40ybl%26pn%3DAarav%2520Sharma%26cu%3DINR',
      false
    );
  end if;

  raise notice 'Seeded sample GFX designer Kairo GFX (id: %)', v_designer_id;
end $$;
