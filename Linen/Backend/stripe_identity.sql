-- Linen Stripe Identity, migration 012
-- Identity verification state rides on the payout row because it is
-- private to each pro (owner read only, service role writes), the same
-- pattern as the Connect payout state. Stripe Identity holds the
-- documents and selfies; Linen stores only the session id, the mapped
-- status, when it verified, and the last error code Stripe reported.
-- Applied to the live project on 2026-11-30.

alter table public.specialist_payouts
  add column if not exists identity_status text not null default 'not_started'
    check (identity_status in ('not_started', 'in_progress', 'verified', 'failed', 'canceled')),
  add column if not exists identity_session_id text,
  add column if not exists identity_verified_at timestamptz,
  add column if not exists identity_last_error text;
