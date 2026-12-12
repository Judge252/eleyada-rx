import "server-only";
import { requireRole } from "@/lib/auth/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import type { AdminEvent, Directory, PrescriptionDetail } from "./types";

export async function doctorDirectory() {
  await requireRole("admin");
  const client = await createServerSupabaseClient();
  const { data, error } = await client.rpc("rx_admin_doctors");
  if (error || !data) throw new Error("Admin directory unavailable");
  return data as unknown as Directory;
}

export async function prescriptionDetail(id: string) {
  await requireRole("admin");
  const client = await createServerSupabaseClient();
  const { data, error } = await client.rpc("rx_admin_prescription", { p_id: id });
  if (error) throw new Error("Prescription unavailable");
  return data as unknown as PrescriptionDetail | null;
}

export async function activity(offset: number) {
  await requireRole("admin");
  const client = await createServerSupabaseClient();
  const { data, error } = await client.rpc("rx_admin_activity", { p_offset: offset });
  if (error) throw new Error("Activity unavailable");
  return data as unknown as AdminEvent[];
}
