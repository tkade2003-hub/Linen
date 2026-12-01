// Starts or resumes Stripe Identity verification for the signed in
// cleaner and returns the hosted flow URL. The hosted page lives on
// Stripe's own domain and collects the photo ID and selfie there; the
// app rechecks status when the cleaner comes back. A session that is
// still open resumes instead of stacking a new one. Deploy with
// verify_jwt on.
import {
  callerId,
  createIdentitySession,
  ensurePayoutRow,
  fetchIdentitySession,
  identityStatusForSession,
  json,
  serviceClient,
  syncIdentityRow,
} from "../_shared/connect.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const profileId = callerId(req);
  if (!profileId) return json({ error: "unauthorized" }, 401);
  const sb = serviceClient();
  try {
    let row = await ensurePayoutRow(sb, profileId);
    if (row.identity_status === "verified") {
      return json({ status: "verified", url: null, payout: row });
    }
    if (row.identity_session_id) {
      const existing = await fetchIdentitySession(row.identity_session_id);
      const mapped = identityStatusForSession(existing);
      if (mapped === "verified") {
        row = await syncIdentityRow(sb, profileId, existing);
        return json({ status: "verified", url: null, payout: row });
      }
      if (mapped === "in_progress" && existing.url) {
        row = await syncIdentityRow(sb, profileId, existing);
        return json({ status: mapped, url: existing.url, payout: row });
      }
      // Canceled or failed sessions are replaced with a fresh one below.
    }
    const session = await createIdentitySession(profileId);
    row = await syncIdentityRow(sb, profileId, session);
    return json({ status: row.identity_status, url: session.url ?? null, payout: row });
  } catch (e) {
    return json({ error: "identity_start_failed", message: e instanceof Error ? e.message : String(e) }, 502);
  }
});
