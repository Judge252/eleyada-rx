"use server";

import { redirect } from "next/navigation";
import { authClient, credentialUpdate } from "@/lib/admin/credentials";
import { passwordChangeRequired } from "@/lib/auth/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";

export async function changePassword(_previous: string, input: FormData): Promise<string> {
  if (!await passwordChangeRequired()) redirect("/login");
  const current = String(input.get("current") ?? "");
  const password = String(input.get("password") ?? "");
  if (!current || current.length > 1024 || password.length < 12 ||
      Buffer.byteLength(password, "utf8") > 72 || password === current ||
      password !== input.get("confirm")) return "admin_password_rules";

  try {
    const client = await createServerSupabaseClient();
    const { data: { user } } = await client.auth.getUser();
    if (!user?.email) return "admin_password_failed";
    const verified = await authClient().auth.signInWithPassword({ email: user.email, password: current });
    const verifiedUser = verified.data.user;
    if (verified.error || verifiedUser?.id !== user.id || verifiedUser.app_metadata.rx_password_pending !== true)
      return "admin_password_failed";

    const updated = await authClient(true).auth.admin.updateUserById(user.id, {
      password,
      app_metadata: credentialUpdate("change", verifiedUser.app_metadata.rx_password_version),
    });
    if (updated.error) return "admin_password_failed";
    await client.auth.signOut({ scope: "local" }).catch(() => {});
  } catch {
    return "admin_password_failed";
  }
  redirect("/login?changed=1");
}
