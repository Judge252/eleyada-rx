import { LoginForm } from "@/components/login-form";
import { getAccount, passwordChangeRequired } from "@/lib/auth/server";
import { roleHome } from "@/lib/auth/access";
import { redirect } from "next/navigation";

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string; changed?: string }>;
}) {
  const account = await getAccount();
  if (account) redirect(roleHome(account.role));
  if (await passwordChangeRequired()) redirect("/change-password");
  const { reason, changed } = await searchParams;
  return <LoginForm accessDenied={reason === "access"} passwordChanged={changed === "1"} />;
}
