"use client";

import { useActionState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { SignOutButton } from "@/components/session-controls";
import { Notice, Shell } from "@/components/rx/shell";
import { changePassword } from "./action";

export default function ChangeForm() {
  const { t } = useI18n();
  const [error, submit, pending] = useActionState(changePassword, "");
  return (
    <Shell narrow>
      <h1 className="cx-title">{t("admin_change_password")}</h1>
      <form className="cx-panel cx-grid" action={submit}>
        <p className="cx-hint">{t("admin_password_rules")}</p>
        {error && <Notice tone="error">{t(error)}</Notice>}
        <label className="cx-field">{t("admin_current_password")}
          <input className="cx-input" name="current" type="password" autoComplete="current-password" required />
        </label>
        <label className="cx-field">{t("admin_new_password")}
          <input className="cx-input" name="password" type="password" autoComplete="new-password" minLength={12} required />
        </label>
        <label className="cx-field">{t("admin_confirm_password")}
          <input className="cx-input" name="confirm" type="password" autoComplete="new-password" minLength={12} required />
        </label>
        <button className="cx-btn" disabled={pending}>{t("admin_change_password")}</button>
      </form>
      <SignOutButton />
    </Shell>
  );
}
