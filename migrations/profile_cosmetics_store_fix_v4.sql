-- Fix purchase_cosmetic_with_gems to include wallet_id, old_balance, new_balance in transactions
-- and lock down direct user_cosmetics writes.

REVOKE INSERT, UPDATE, DELETE ON public.user_cosmetics FROM authenticated;
DROP POLICY IF EXISTS "user_cosmetics_insert_own" ON public.user_cosmetics;
DROP POLICY IF EXISTS "user_cosmetics_update_own" ON public.user_cosmetics;
DROP POLICY IF EXISTS "user_cosmetics_delete_own" ON public.user_cosmetics;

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
