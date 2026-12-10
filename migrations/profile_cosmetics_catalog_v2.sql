-- DB-driven Overlay-Only Avatar Frames & Profile Screen Themes catalog
-- Add new frames or themes anytime by inserting rows into public.profile_cosmetics_catalog.
-- Upload a transparent .gif, animated .webp (recommended), or .png to ImageKit/Storage
-- and set overlay_url to that public URL. (Note: .webm video is not an image format; use .gif or .webp.)

CREATE TABLE IF NOT EXISTS public.profile_cosmetics_catalog (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('frame', 'theme')),
  name TEXT NOT NULL,
  overlay_url TEXT,
  sort_order INTEGER NOT NULL DEFAULT 100,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.profile_cosmetics_catalog ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.profile_cosmetics_catalog FROM anon;
GRANT SELECT ON public.profile_cosmetics_catalog TO authenticated;

DROP POLICY IF EXISTS "Authenticated read active cosmetics catalog" ON public.profile_cosmetics_catalog;
CREATE POLICY "Authenticated read active cosmetics catalog"
  ON public.profile_cosmetics_catalog
  FOR SELECT
  TO authenticated
  USING (is_active = true);

-- Seed defaults + Moonlite Butterfly frame (set overlay_url to your uploaded GIF/WebP URL)
INSERT INTO public.profile_cosmetics_catalog (id, kind, name, overlay_url, sort_order)
VALUES
  ('none', 'frame', 'None', NULL, 0),
  ('moonlite_butterfly', 'frame', 'Moonlite Butterfly', NULL, 10),
  ('default', 'theme', 'Default', NULL, 0)
ON CONFLICT (id) DO NOTHING;
