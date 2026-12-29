"use server";

import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth/server";
import { loginEmail, normalizeUsername } from "@/lib/auth/username";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { normalizeIsraeliId } from "@/lib/experience/contracts";
import { UUID } from "@/lib/drafts/validation";
import { AuthConfigurationError, authClient, credentialUpdate, doctorPassword } from "./credentials";
import type { AdminState, Directory, PrescriptionSummary } from "./types";

const value = (input: FormData, key: string) => String(input.get(key) ?? "").trim();

export async function manageDoctor(input: FormData): Promise<AdminState> {
  const admin = await requireRole("admin");
  const client = await createServerSupabaseClient();
  const action = value(input, "operation");
  const id = value(input, "id");
  if (action !== "create" && !UUID.test(id)) return { error: "admin_invalid" };

  try {
    if (action === "activate" || action === "deactivate") {
      const { error } = await client.rpc("rx_admin_doctor_status", { p_id: id, p_active: action === "activate" });
      if (error) return { error: error.code === "22023" ? "admin_clinic_required" : "admin_failed" };
      revalidatePath("/admin/doctors");
      return { success: "admin_saved" };
    }

    if (action === "reset") {
      const target = await client.rpc("rx_admin_auth_target", { p_id: id, p_email: "" });
      if (target.error || !target.data) return { error: "admin_failed" };
      const directory = await client.rpc("rx_admin_doctors");
      const doctor = (directory.data as Directory | null)?.doctors.find(item => item.id === id);
      if (!doctor) return { error: "admin_failed" };
      const { password } = await resetPassword(id, admin.id, doctor.name_en ?? doctor.username);
      revalidatePath("/admin/doctors");
      return { password, handoverId: randomUUID() };
    }

    const p_he = value(input, "he");
    const p_en = value(input, "en");
    const p_license = value(input, "license");
    const p_clinic_name = value(input, "clinic");
    if (!p_he || p_he.length > 160 || !p_en || p_en.length > 160 ||
        !/^[0-9]{1,32}$/.test(p_license) || !p_clinic_name || p_clinic_name.length > 160) return { error: "admin_invalid" };
    const profile = { p_he, p_en, p_license, p_clinic_name };
    if (action === "edit") {
      const { error } = await client.rpc("rx_admin_save_doctor_with_clinic_name", { ...profile, p_id: id, p_create: false });
      if (error) return { error: error.code === "PT422" ? "admin_clinic_ambiguous" :
        error.code === "22023" ? "admin_clinic_required" : "admin_failed" };
      revalidatePath("/admin/doctors");
      return { success: "admin_saved" };
    }
    const username = normalizeUsername(value(input, "username"));
    if (action !== "create" || !username) return { error: "admin_invalid" };

    const email = loginEmail(username, process.env.RX_LOGIN_EMAIL_DOMAIN || undefined);
    const target = await client.rpc("rx_admin_auth_target", { p_email: email });
    if (target.error) return { error: "admin_failed" };
    const existing = target.data as { id: string; mapped: boolean; onboarding: boolean } | null;
    if (existing && (existing.mapped || !existing.onboarding)) return { error: "admin_duplicate" };
    let password = doctorPassword(p_en);
    let userId = existing?.id;
    let version = randomUUID();
    if (!userId) {
      const result = await authClient(true).auth.admin.createUser({
        email, password, email_confirm: true,
        app_metadata: { rx_onboarding: true, rx_password_pending: false, rx_password_version: version },
      });
      if (result.error || !result.data.user) {
        if (result.error?.status === 401 || result.error?.status === 403) return { error: "admin_auth_config" };
        return { error: result.error?.code === "email_exists" ? "admin_duplicate" : "admin_failed" };
      }
      userId = result.data.user.id;
    } else {
      ({ password, version } = await resetPassword(userId, admin.id, p_en, "resume"));
    }

    const { error } = await client.rpc("rx_admin_save_doctor_with_clinic_name", {
      ...profile, p_id: userId, p_create: true, p_email: email, p_version: version,
    });
    if (error) return { error: error.code === "23505" ? "admin_duplicate" :
      error.code === "PT422" ? "admin_clinic_ambiguous" :
      error.code === "22023" ? "admin_clinic_required" : "admin_retry_onboarding" };
    revalidatePath("/admin/doctors");
    return { password, handoverId: randomUUID() };
  } catch (error) {
    if (error instanceof AuthConfigurationError) return { error: "admin_auth_config" };
    return { error: "admin_failed" };
  }
}

async function resetPassword(id: string, actor: string, name: string, action: "reset" | "resume" = "reset") {
  const { admin } = authClient(true).auth;
  const { data, error } = await admin.getUserById(id);
  if (error || !data.user) throw new Error("Doctor unavailable");
  const password = doctorPassword(name);
  const metadata = credentialUpdate(action, data.user.app_metadata.rx_password_version, actor);
  const updated = await admin.updateUserById(id, {
    password,
    app_metadata: metadata,
  });
  if (updated.error) throw new Error("Password reset failed");
  return { password, version: metadata.rx_password_version };
}

export async function findPrescriptions(_previous: AdminState, input: FormData): Promise<AdminState> {
  await requireRole("admin");
  const rawId = value(input, "patient");
  const patient = rawId ? normalizeIsraeliId(rawId) : null;
  const reference = value(input, "reference");
  const doctor = value(input, "doctor");
  const clinic = value(input, "clinic");
  const from = value(input, "from");
  const to = value(input, "to");
  const status = value(input, "status");
  const offset = Number(value(input, "offset"));
  if ((rawId && !patient) || (doctor && !UUID.test(doctor)) || (clinic && !UUID.test(clinic)) ||
      [from, to].some(date => date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) ||
      (from && to && from > to) || reference.length > 80 || !Number.isSafeInteger(offset) || offset < 0) {
    return { error: "admin_invalid_search" };
  }
  try {
    const client = await createServerSupabaseClient();
    const { data, error } = await client.rpc("rx_admin_find_prescriptions", {
      p_reference: reference || undefined, p_identifier: patient || undefined,
      p_doctor: doctor || undefined, p_clinic: clinic || undefined,
      p_from: from || undefined, p_to: to || undefined, p_status: status || undefined, p_offset: offset,
    });
    if (error) return { error: error.code === "22023" ? "admin_invalid_search" : "admin_failed" };
    return { prescriptions: data as unknown as PrescriptionSummary[], offset };
  } catch {
    return { error: "admin_failed" };
  }
}
