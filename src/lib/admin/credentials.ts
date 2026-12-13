import "server-only";
import { randomBytes, randomUUID } from "node:crypto";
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

export function temporaryPassword() {
  return "Rx!" + randomBytes(24).toString("base64url") + "9";
}

export function credentialUpdate(action: "reset" | "resume" | "change", previous: unknown, actor?: string) {
  return {
    rx_password_action: action,
    rx_previous_password_version: previous ?? null,
    rx_password_version: randomUUID(),
    rx_password_pending: action !== "change",
    ...(actor && { rx_password_actor: actor }),
  };
}
