import "server-only";
import { randomInt, randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import { getSupabasePublicConfig } from "@/lib/supabase/config";

export class AuthConfigurationError extends Error {}

export function authClient(privileged = false) {
  const { url, publishableKey } = getSupabasePublicConfig();
  const key = privileged ? process.env.RX_SUPABASE_AUTH_SECRET?.trim() : publishableKey;
  if (!key || (privileged && !key.startsWith("sb_secret_"))) {
    throw new AuthConfigurationError("Authentication configuration unavailable");
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (input, init) => fetch(input, { ...init, cache: "no-store", signal: init?.signal ?? AbortSignal.timeout(12000) }) },
  });
}

// The password the administrator hands to the doctor: the doctor's first name and six random digits,
// e.g. "Salem482913". The digits matter: the name alone is printed on every prescription.
export function doctorPassword(name: string) {
  const word = name.normalize("NFKD").replace(/[^A-Za-z\s]/g, "").split(/\s+/)
    .find(part => part.length >= 2 && !/^(dr|doctor|prof)$/i.test(part)) ?? "Doctor";
  return word[0].toUpperCase() + word.slice(1).toLowerCase() + randomInt(100000, 1000000);
}

export function credentialUpdate(action: "reset" | "resume", previous: unknown, actor: string) {
  return {
    rx_password_action: action,
    rx_previous_password_version: previous ?? null,
    rx_password_version: randomUUID(),
    rx_password_pending: false,
    rx_password_actor: actor,
  };
}
