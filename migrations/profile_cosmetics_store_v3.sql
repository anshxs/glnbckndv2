-- Cosmetics Store Pricing & Ownership (Gems + INR / Google Play Billing)

ALTER TABLE public.profile_cosmetics_catalog
  ADD COLUMN IF NOT EXISTS price_type TEXT NOT NULL DEFAULT 'free',
  ADD COLUMN IF NOT EXISTS price_amount INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS play_product_id TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profile_cosmetics_catalog_price_type_check'
  ) THEN
    ALTER TABLE public.profile_cosmetics_catalog
      ADD CONSTRAINT profile_cosmetics_catalog_price_type_check
      CHECK (price_type IN ('free', 'gems', 'inr'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profile_cosmetics_catalog_price_amount_check'
  ) THEN
    ALTER TABLE public.profile_cosmetics_catalog
      ADD CONSTRAINT profile_cosmetics_catalog_price_amount_check
      CHECK (price_amount >= 0);
  END IF;
END $$;

-- Ownership table: only backend service_role writes here after verifying gems or Google Play receipt.
CREATE TABLE IF NOT EXISTS public.user_owned_cosmetics (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  cosmetic_id TEXT NOT NULL REFERENCES public.profile_cosmetics_catalog(id) ON DELETE CASCADE,
  purchase_type TEXT NOT NULL CHECK (purchase_type IN ('gems', 'google_play')),
  amount_paid INTEGER NOT NULL DEFAULT 0,
  play_order_id TEXT,
  play_purchase_token TEXT,
  purchased_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, cosmetic_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_owned_cosmetics_play_token
  ON public.user_owned_cosmetics (play_purchase_token)
  WHERE play_purchase_token IS NOT NULL;

ALTER TABLE public.user_owned_cosmetics ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_owned_cosmetics FROM anon;
REVOKE ALL ON public.user_owned_cosmetics FROM authenticated;
GRANT SELECT ON public.user_owned_cosmetics TO authenticated;

DROP POLICY IF EXISTS "Users read own owned cosmetics" ON public.user_owned_cosmetics;
CREATE POLICY "Users read own owned cosmetics"
  ON public.user_owned_cosmetics
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

-- Lock down user_cosmetics writes so clients cannot bypass ownership checks via direct Supabase calls.
REVOKE INSERT, UPDATE, DELETE ON public.user_cosmetics FROM authenticated;
DROP POLICY IF EXISTS "user_cosmetics_insert_own" ON public.user_cosmetics;
DROP POLICY IF EXISTS "user_cosmetics_update_own" ON public.user_cosmetics;
DROP POLICY IF EXISTS "user_cosmetics_delete_own" ON public.user_cosmetics;

-- Atomic Gems purchase RPC (callable only by service_role)
CREATE OR REPLACE FUNCTION public.purchase_cosmetic_with_gems(
  p_user_id UUID,
  p_cosmetic_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_price_type TEXT;
  v_price_amount INTEGER;
  v_name TEXT;
  v_wallet_id UUID;
  v_balance INTEGER;
  v_new_balance INTEGER;
BEGIN
  SELECT price_type, price_amount, name
    INTO v_price_type, v_price_amount, v_name
  FROM public.profile_cosmetics_catalog
  WHERE id = p_cosmetic_id AND is_active = true;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Cosmetic not found');
  END IF;

  IF v_price_type <> 'gems' OR v_price_amount <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'This item cannot be bought with gems');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.user_owned_cosmetics
    WHERE user_id = p_user_id AND cosmetic_id = p_cosmetic_id
  ) THEN
    SELECT balance INTO v_balance FROM public.wallets WHERE user_id = p_user_id;
    RETURN jsonb_build_object('ok', true, 'alreadyOwned', true, 'newBalance', COALESCE(v_balance, 0));
  END IF;

  SELECT id, balance INTO v_wallet_id, v_balance
  FROM public.wallets
  WHERE user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND OR v_balance < v_price_amount THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', format('Insufficient gems (need %s gems)', v_price_amount)
    );
  END IF;

  v_new_balance := v_balance - v_price_amount;

  UPDATE public.wallets
  SET balance = v_new_balance, last_updated = now()
  WHERE user_id = p_user_id;

  INSERT INTO public.user_owned_cosmetics (
    user_id, cosmetic_id, purchase_type, amount_paid
  ) VALUES (
    p_user_id, p_cosmetic_id, 'gems', v_price_amount
  );

  INSERT INTO public.transactions (
    user_id, wallet_id, amount, old_balance, new_balance, transaction_type, description, status
  ) VALUES (
    p_user_id, v_wallet_id, -v_price_amount, v_balance, v_new_balance, 'cosmetic_purchase', format('Unlocked %s', v_name), 'completed'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'alreadyOwned', false,
    'newBalance', v_new_balance
  );
END;
$$;

REVOKE ALL ON FUNCTION public.purchase_cosmetic_with_gems(UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.purchase_cosmetic_with_gems(UUID, TEXT) FROM anon;
REVOKE ALL ON FUNCTION public.purchase_cosmetic_with_gems(UUID, TEXT) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.purchase_cosmetic_with_gems(UUID, TEXT) TO service_role;

-- Example pricing updates:
-- 1) Gems item:
-- UPDATE public.profile_cosmetics_catalog SET price_type = 'gems', price_amount = 150, play_product_id = NULL WHERE id = 'moonlite_butterfly';
-- 2) Rupees (Google Play Billing) item:
-- UPDATE public.profile_cosmetics_catalog SET price_type = 'inr', price_amount = 49, play_product_id = 'frame_moonlite_butterfly' WHERE id = 'moonlite_butterfly';
