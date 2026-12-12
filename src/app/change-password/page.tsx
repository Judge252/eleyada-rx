import { redirect } from "next/navigation";
import { passwordChangeRequired } from "@/lib/auth/server";
import ChangeForm from "./form";

export default async function ChangePasswordPage() {
  if (!await passwordChangeRequired()) redirect("/login");
  return <ChangeForm />;
}
