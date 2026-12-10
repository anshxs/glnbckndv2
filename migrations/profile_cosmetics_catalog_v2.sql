-- DB-driven Avatar Frames & Profile Screen Themes catalog
-- Add new frames or themes anytime by inserting rows into public.profile_cosmetics_catalog.
-- For animated frames, upload a transparent .gif or animated .webp (recommended) to ImageKit/Storage
-- and set overlay_url to that public URL. (Note: .webm video is not an image format; use .gif or .webp.)

CREATE TABLE IF NOT EXISTS public.profile_cosmetics_catalog (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('frame', 'theme')),
  name TEXT NOT NULL,
  overlay_url TEXT,
  colors JSONB NOT NULL DEFAULT '[]'::jsonb,
  glow_color TEXT,
  accent_color TEXT,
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

-- Seed built-in frames (including Moonlite Butterfly — set overlay_url to your uploaded GIF/WebP URL)
INSERT INTO public.profile_cosmetics_catalog (id, kind, name, overlay_url, colors, glow_color, sort_order)
VALUES
  ('none', 'frame', 'None', NULL, '[]'::jsonb, NULL, 0),
  ('moonlite_butterfly', 'frame', 'Moonlite Butterfly', NULL, '["#E879F9", "#A855F7", "#818CF8"]'::jsonb, '#C084FC', 10),
  ('gold_champion', 'frame', 'Champion Gold', NULL, '["#FDE68A", "#F59E0B", "#B45309"]'::jsonb, '#F59E0B', 20),
  ('cyber_neon', 'frame', 'Cyber Neon', NULL, '["#22D3EE", "#3B82F6", "#A855F7"]'::jsonb, '#38BDF8', 30),
  ('crimson_flame', 'frame', 'Crimson Flame', NULL, '["#FF8A00", "#EF4444", "#991B1B"]'::jsonb, '#EF4444', 40),
  ('emerald_pulse', 'frame', 'Emerald Pulse', NULL, '["#4ADE80", "#10B981", "#047857"]'::jsonb, '#22C55E', 50),
  ('void_amethyst', 'frame', 'Void Amethyst', NULL, '["#E879F9", "#8B5CF6", "#4C1D95"]'::jsonb, '#A855F7', 60)
ON CONFLICT (id) DO NOTHING;

-- Seed built-in profile themes
INSERT INTO public.profile_cosmetics_catalog (id, kind, name, overlay_url, colors, accent_color, sort_order)
VALUES
  ('default', 'theme', 'Obsidian', NULL, '["#000000", "#000000"]'::jsonb, '#FFFFFF', 0),
  ('gold_royale', 'theme', 'Gold Royale', NULL, '["#2B2108", "#0B0904", "#000000"]'::jsonb, '#FBBF24', 10),
  ('cyber_blue', 'theme', 'Cyber Blue', NULL, '["#072235", "#040D14", "#000000"]'::jsonb, '#38BDF8', 20),
  ('crimson_arena', 'theme', 'Crimson Arena', NULL, '["#330C0C", "#120505", "#000000"]'::jsonb, '#EF4444', 30),
  ('emerald_ops', 'theme', 'Emerald Ops', NULL, '["#06291A", "#03100A", "#000000"]'::jsonb, '#4ADE80', 40),
  ('amethyst_night', 'theme', 'Amethyst', NULL, '["#230C38", "#0C0514", "#000000"]'::jsonb, '#C084FC', 50)
ON CONFLICT (id) DO NOTHING;
