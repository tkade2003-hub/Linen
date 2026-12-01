// Shared helpers for the Linen Stripe Connect functions.
// The app sends the Rork Auth JWT. The Supabase gateway verifies it before
// the function runs (verify_jwt on), so reading the sub claim here is safe.
// Writes go through the service role because specialist_payouts and
// connect_transfers have no client write policies by design.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function callerId(req: Request): string | null {
  const auth = req.headers.get("Authorization") ?? "";
  const token = auth.replace(/^Bearer\s+/i, "");
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(
      atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")),
    );
    return typeof payload.sub === "string" && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

export function serviceClient() {
  return createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
}

function encodeForm(prefix: string, value: unknown, out: URLSearchParams) {
  if (value === null || value === undefined) return;
  if (typeof value === "object" && !Array.isArray(value)) {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      encodeForm(`${prefix}[${k}]`, v, out);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => encodeForm(`${prefix}[${i}]`, v, out));
    return;
  }
  out.append(prefix, String(value));
}

export async function stripe(
  path: string,
  method: "GET" | "POST",
  params?: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; data: any }> {
  const key = Deno.env.get("STRIPE_SECRET_KEY");
  if (!key) return { ok: false, status: 500, data: { error: { code: "stripe_not_configured", message: "STRIPE_SECRET_KEY is not set" } } };
  const form = new URLSearchParams();
  if (params) for (const [k, v] of Object.entries(params)) encodeForm(k, v, form);
  const res = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body: method === "POST" ? form.toString() : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export function statusForAccount(acct: any): string {
  if (acct?.requirements?.disabled_reason) return "restricted";
  if (acct?.details_submitted && acct?.payouts_enabled) return "complete";
  return "in_progress";
}

/// Returns the cleaner's payout row, creating the row and the Stripe
/// Express connected account on first use. This is the Connect signup: the
/// account exists from here, and Stripe's onboarding component collects the
/// identity, tax, and bank details against it.
export async function ensurePayoutAccount(sb: any, profileId: string) {
  let { data: row } = await sb
    .from("specialist_payouts")
    .select("*")
    .eq("profile_id", profileId)
    .maybeSingle();
  if (!row) {
    const ins = await sb
      .from("specialist_payouts")
      .insert({ profile_id: profileId })
      .select()
      .single();
    if (ins.error) throw new Error(ins.error.message);
    row = ins.data;
  }
  if (!row.stripe_account_id) {
    const created = await stripe("/accounts", "POST", {
      type: "express",
      country: "US",
      business_type: "individual",
      business_profile: {
        mcc: "7349",
        product_description: "House cleaning services booked through the Linen app",
        url: "https://tkade2003-hub.github.io/linen-landing/",
      },
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      metadata: { profile_id: profileId },
    });
    if (!created.ok) {
      throw new Error(created.data?.error?.message ?? "Stripe account creation failed");
    }
    const upd = await sb
      .from("specialist_payouts")
      .update({ stripe_account_id: created.data.id, onboarding_status: "in_progress", updated_at: new Date().toISOString() })
      .eq("profile_id", profileId)
      .select()
      .single();
    if (upd.error) throw new Error(upd.error.message);
    row = upd.data;
  }
  return row;
}

/// Reapplies the individual business profile (cleaning industry, service
/// description, site) and returns a Stripe hosted onboarding link. The
/// profile update must not include business_type: Stripe rejects the whole
/// update when it does. The hosted page lives on Stripe's own domain and
/// returns to a plain done page, never an app scheme link.
export async function createHostedOnboardingLink(accountId: string): Promise<string> {
  await stripe(`/accounts/${accountId}`, "POST", {
    business_profile: {
      mcc: "7349",
      product_description: "House cleaning services booked through the Linen app",
      url: "https://tkade2003-hub.github.io/linen-landing/",
    },
  });
  const done = "https://tkade2003-hub.github.io/linen-landing/payout-done.html";
  const link = await stripe("/account_links", "POST", {
    account: accountId,
    refresh_url: done,
    return_url: done,
    type: "account_onboarding",
  });
  if (!link.ok || !link.data?.url) {
    throw new Error(link.data?.error?.message ?? "Could not create the onboarding link");
  }
  return link.data.url;
}

/// Creates a single use Account Session for the embedded account
/// onboarding component on a connected account.
export async function createOnboardingSession(accountId: string) {
  const session = await stripe("/account_sessions", "POST", {
    account: accountId,
    components: {
      account_onboarding: {
        enabled: true,
        features: { external_account_collection: true },
      },
    },
  });
  if (!session.ok) {
    throw new Error(session.data?.error?.message ?? "Could not create the account session");
  }
  return session.data.client_secret as string;
}

export async function syncAccountRow(sb: any, profileId: string, acct: any) {
  const patch = {
    stripe_account_id: acct.id,
    charges_enabled: !!acct.charges_enabled,
    payouts_enabled: !!acct.payouts_enabled,
    details_submitted: !!acct.details_submitted,
    onboarding_status: statusForAccount(acct),
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await sb
    .from("specialist_payouts")
    .update(patch)
    .eq("profile_id", profileId)
    .select()
    .single();
  if (error) throw new Error(error.message);
  await refreshSpecialistReady(sb, profileId);
  return data;
}

/// The public specialists list reads payout_ready off the specialists row
/// itself, because payout rows are private to each pro. A cleaner is
/// ready only when every Stripe run gate is green: Connect onboarding
/// complete, payouts enabled, and Stripe Identity verified. This is the
/// one place that flag is computed, called from every state writer.
export async function refreshSpecialistReady(sb: any, profileId: string) {
  const { data: row } = await sb
    .from("specialist_payouts")
    .select("onboarding_status, payouts_enabled, identity_status")
    .eq("profile_id", profileId)
    .maybeSingle();
  const ready = !!row &&
    row.onboarding_status === "complete" &&
    row.payouts_enabled === true &&
    row.identity_status === "verified";
  await sb
    .from("specialists")
    .update({ payout_ready: ready })
    .eq("profile_id", profileId);
  return ready;
}

/// Returns the cleaner's payout row, creating the bare row on first use
/// so the identity step can run before a Connect account exists.
export async function ensurePayoutRow(sb: any, profileId: string) {
  const { data: row } = await sb
    .from("specialist_payouts")
    .select("*")
    .eq("profile_id", profileId)
    .maybeSingle();
  if (row) return row;
  const ins = await sb
    .from("specialist_payouts")
    .insert({ profile_id: profileId })
    .select()
    .single();
  if (ins.error) throw new Error(ins.error.message);
  return ins.data;
}

/// Maps a Stripe Identity VerificationSession status onto the stored
/// identity_status values. requires_input with an error means the check
/// failed and the cleaner retries; without an error it means the flow
/// was left part way and can resume.
export function identityStatusForSession(session: any): string {
  switch (session?.status) {
    case "verified": return "verified";
    case "canceled": return "canceled";
    case "processing": return "in_progress";
    case "requires_input": return session?.last_error ? "failed" : "in_progress";
    default: return "in_progress";
  }
}

/// Writes a VerificationSession's state onto the payout row and keeps
/// the public ready flag in step. Returns the updated row.
export async function syncIdentityRow(sb: any, profileId: string, session: any) {
  const status = identityStatusForSession(session);
  const patch: Record<string, unknown> = {
    identity_session_id: session.id,
    identity_status: status,
    identity_last_error: session?.last_error?.code ?? null,
    updated_at: new Date().toISOString(),
  };
  if (status === "verified") {
    const { data: current } = await sb
      .from("specialist_payouts")
      .select("identity_verified_at")
      .eq("profile_id", profileId)
      .maybeSingle();
    if (!current?.identity_verified_at) {
      patch.identity_verified_at = new Date().toISOString();
    }
  }
  const { data, error } = await sb
    .from("specialist_payouts")
    .update(patch)
    .eq("profile_id", profileId)
    .select()
    .single();
  if (error) throw new Error(error.message);
  await refreshSpecialistReady(sb, profileId);
  return data;
}

/// Creates a Stripe Identity VerificationSession for the hosted flow:
/// a government photo ID plus a matching selfie, checked by Stripe.
/// Linen never receives or stores the documents themselves.
export async function createIdentitySession(profileId: string) {
  const done = "https://tkade2003-hub.github.io/linen-landing/payout-done.html";
  const session = await stripe("/identity/verification_sessions", "POST", {
    type: "document",
    metadata: { profile_id: profileId },
    options: {
      document: {
        allowed_types: ["driving_license", "passport", "id_card"],
        require_id_number: true,
        require_live_capture: true,
        require_matching_selfie: true,
      },
    },
    return_url: done,
  });
  if (!session.ok || !session.data?.id) {
    throw new Error(session.data?.error?.message ?? "Could not create the identity session");
  }
  return session.data;
}

export async function fetchIdentitySession(sessionId: string) {
  const session = await stripe(`/identity/verification_sessions/${sessionId}`, "GET");
  if (!session.ok) {
    throw new Error(session.data?.error?.message ?? "Could not read the identity session");
  }
  return session.data;
}
