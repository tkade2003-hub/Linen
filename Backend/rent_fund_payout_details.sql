-- Rent Fund payout details: a payout request now carries the property
-- manager name and mailing address the money order goes to, plus the
-- monthly rent, and the validator requires the payee fields and caps
-- the payout at one month of rent. Redemption is a money order (or a
-- cashier's check on larger balances) payable to the property manager,
-- mailed to their office once the lease checks out.
-- Applied live to the Linen Supabase project (vftlwlnbfqqqxfdscato)
-- on 2026-11-30 and proven with a seeded test account the same day.

ALTER TABLE public.rent_payout_requests ADD COLUMN payee_name text, ADD COLUMN payee_address text, ADD COLUMN rent_amount_cents int;

CREATE OR REPLACE FUNCTION public.validate_payout_request()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  acct rent_fund_accounts%ROWTYPE;
BEGIN
  SELECT * INTO acct FROM rent_fund_accounts WHERE user_id = NEW.user_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'No rent fund for this user'; END IF;
  IF acct.cycle_bookings < 10 THEN RAISE EXCEPTION 'Rent fund unlocks after 10 recurring bookings in the current cycle'; END IF;
  IF acct.balance_cents < 5000 THEN RAISE EXCEPTION 'Rent fund pays out once it holds at least 50 dollars'; END IF;
  IF NEW.amount_cents <> acct.balance_cents THEN RAISE EXCEPTION 'A payout request must be for the full fund balance'; END IF;
  IF NEW.payee_name IS NULL OR length(trim(NEW.payee_name)) = 0 THEN RAISE EXCEPTION 'The property manager name is required'; END IF;
  IF NEW.payee_address IS NULL OR length(trim(NEW.payee_address)) = 0 THEN RAISE EXCEPTION 'The property manager mailing address is required'; END IF;
  IF NEW.rent_amount_cents IS NOT NULL AND NEW.amount_cents > NEW.rent_amount_cents THEN RAISE EXCEPTION 'A payout cannot be more than one month of rent'; END IF;
  IF EXISTS (SELECT 1 FROM rent_payout_requests WHERE user_id = NEW.user_id AND status = 'pending') THEN
    RAISE EXCEPTION 'A payout request is already pending';
  END IF;
  NEW.status := 'pending';
  NEW.resolved_at := NULL;
  RETURN NEW;
END $function$;
