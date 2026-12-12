import { redirect } from "next/navigation";
import { requireRole } from "@/lib/auth/server";

export default async function AdminPage() {
  await requireRole("admin");
  redirect("/admin/doctors");
}
