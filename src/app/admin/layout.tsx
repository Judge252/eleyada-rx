import Link from "next/link";
import { requireRole } from "@/lib/auth/server";
import { getI18n } from "@/lib/i18n/server";
import { SessionGuard, SignOutButton } from "@/components/session-controls";
import { LanguageSwitcher } from "@/lib/i18n/client";
import "./admin.css";

export const dynamic = "force-dynamic";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const admin = await requireRole("admin");
  const { t } = await getI18n();
  return (
    <div className="cx-app rx-admin">
      <SessionGuard role="admin" identity={admin.id} />
      <header className="rx-admin-header cx-noprint">
        <div className="rx-admin-bar">
          <Link className="rx-admin-brand" href="/admin">Clinic RX <span>{t("admin_title")}</span></Link>
          <div className="rx-admin-account"><bdi>{admin.displayName}</bdi><LanguageSwitcher /><SignOutButton /></div>
        </div>
        <nav aria-label={t("admin_title")} className="rx-admin-nav">
          <Link href="/admin/doctors" prefetch={false}>{t("admin_doctors")}</Link>
          <Link href="/admin/prescriptions" prefetch={false}>{t("admin_prescriptions")}</Link>
          <Link href="/admin/activity" prefetch={false}>{t("admin_activity")}</Link>
        </nav>
      </header>
      <main className="rx-admin-main">{children}</main>
    </div>
  );
}
