// Refreshes the signed in cleaner's Stripe Identity state from Stripe
// itself and returns the saved payout row, the same shape connect-status
// returns, so the app gate opens the moment Stripe verifies instead of
// waiting on a webhook. Deploy with verify_jwt on.
import {
  callerId,
  fetchIdentitySession,
  json,
  serviceClient,
  syncIdentityRow,
} from "../_shared/connect.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const profileId = callerId(req);
  if (!profileId) return json({ error: "unauthorized" }, 401);
  const sb = serviceClient();
  const { data: row } = await sb
    .from("specialist_payouts")
    .select("*")
    .eq("profile_id", profileId)
    .maybeSingle();
  if (!row || !row.identity_session_id) {
    return json({ payout: row ?? null });
  }
  try {
    const session = await fetchIdentitySession(row.identity_session_id);
    const updated = await syncIdentityRow(sb, profileId, session);
    return json({ payout: updated });
  } catch (e) {
    return json({ error: "identity_status_failed", message: e instanceof Error ? e.message : String(e) }, 502);
  }
});
