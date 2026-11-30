-- Rent Fund: ten percent of every completed and paid weekly or every
-- two weeks booking accrues to the homeowner fund. Every 10 qualifying
-- bookings the full balance (once it holds at least 50 dollars) can be
-- requested as a payout toward rent; marking the request paid settles
-- the account, deducts the balance, and restarts the cycle count.
-- Applied live to the Linen Supabase project (vftlwlnbfqqqxfdscato)
-- on 2026-11-29 and proven end to end with test bookings the same day.
-- Accrual runs in the accrue_rent_fund trigger on bookings, keyed on
-- the status change to completed with payment_status paid, and the
-- unique index on rent_fund_entries.booking_id makes it idempotent.

CREATE TABLE public.rent_fund_accounts (
  user_id text PRIMARY KEY REFERENCES public.profiles(id),
  balance_cents int NOT NULL DEFAULT 0,
  cycle_bookings int NOT NULL DEFAULT 0,
  total_earned_cents int NOT NULL DEFAULT 0,
  total_paid_cents int NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE public.rent_fund_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES public.profiles(id),
  booking_id uuid REFERENCES public.bookings(id),
  kind text NOT NULL CHECK (kind IN ('accrual','payout','adjustment')),
  amount_cents int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX rent_fund_entries_booking_uniq ON public.rent_fund_entries (booking_id) WHERE booking_id IS NOT NULL;
CREATE TABLE public.rent_payout_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES public.profiles(id),
  amount_cents int NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','declined')),
  proof_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
ALTER TABLE public.rent_fund_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rent_fund_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rent_payout_requests ENABLE ROW LEVEL SECURITY;
CREATE POLICY rent_fund_accounts_read_own ON public.rent_fund_accounts FOR SELECT TO authenticated USING (auth.uid()::text = user_id);
CREATE POLICY rent_fund_entries_read_own ON public.rent_fund_entries FOR SELECT TO authenticated USING (auth.uid()::text = user_id);
CREATE POLICY rent_payout_requests_read_own ON public.rent_payout_requests FOR SELECT TO authenticated USING (auth.uid()::text = user_id);
CREATE POLICY rent_payout_requests_insert_own ON public.rent_payout_requests FOR INSERT TO authenticated WITH CHECK (auth.uid()::text = user_id);
CREATE OR REPLACE FUNCTION public.accrue_rent_fund()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  amt int;
BEGIN
  IF NEW.status = 'completed' AND OLD.status <> 'completed'
     AND NEW.payment_status = 'paid'
     AND NEW.frequency IN ('weekly','every_2_weeks')
     AND NEW.client_total_cents IS NOT NULL THEN
    amt := round(NEW.client_total_cents * 0.10)::int;
    IF amt > 0 THEN
      INSERT INTO rent_fund_entries (user_id, booking_id, kind, amount_cents)
      VALUES (NEW.homeowner_id, NEW.id, 'accrual', amt)
      ON CONFLICT (booking_id) WHERE booking_id IS NOT NULL DO NOTHING;
      IF FOUND THEN
        INSERT INTO rent_fund_accounts (user_id, balance_cents, cycle_bookings, total_earned_cents)
        VALUES (NEW.homeowner_id, amt, 1, amt)
        ON CONFLICT (user_id) DO UPDATE
          SET balance_cents = rent_fund_accounts.balance_cents + amt,
              cycle_bookings = rent_fund_accounts.cycle_bookings + 1,
              total_earned_cents = rent_fund_accounts.total_earned_cents + amt,
              updated_at = now();
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $function$;
CREATE TRIGGER bookings_accrue_rent_fund AFTER UPDATE ON public.bookings FOR EACH ROW EXECUTE FUNCTION public.accrue_rent_fund();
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
  IF EXISTS (SELECT 1 FROM rent_payout_requests WHERE user_id = NEW.user_id AND status = 'pending') THEN
    RAISE EXCEPTION 'A payout request is already pending';
  END IF;
  NEW.status := 'pending';
  NEW.resolved_at := NULL;
  RETURN NEW;
END $function$;
CREATE TRIGGER rent_payout_requests_validate BEFORE INSERT ON public.rent_payout_requests FOR EACH ROW EXECUTE FUNCTION public.validate_payout_request();
CREATE OR REPLACE FUNCTION public.settle_payout_request()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  IF NEW.status = 'paid' AND OLD.status = 'pending' THEN
    UPDATE rent_fund_accounts
      SET balance_cents = balance_cents - NEW.amount_cents,
          cycle_bookings = GREATEST(cycle_bookings - 10, 0),
          total_paid_cents = total_paid_cents + NEW.amount_cents,
          updated_at = now()
      WHERE user_id = NEW.user_id;
    INSERT INTO rent_fund_entries (user_id, booking_id, kind, amount_cents)
    VALUES (NEW.user_id, NULL, 'payout', -NEW.amount_cents);
    NEW.resolved_at := now();
  ELSIF NEW.status = 'declined' AND OLD.status = 'pending' THEN
    NEW.resolved_at := now();
  END IF;
  RETURN NEW;
END $function$;
CREATE TRIGGER rent_payout_requests_settle BEFORE UPDATE ON public.rent_payout_requests FOR EACH ROW EXECUTE FUNCTION public.settle_payout_request();
