"use client";
import { useI18n } from "@/lib/i18n/client";
import { useActionState, useEffect } from "react";
import { LogOut } from "lucide-react";
import { signOut } from "@/lib/auth/actions";
import { roleHome, type AppRole } from "@/lib/auth/access";

export function SignOutButton() {
  const { t } = useI18n();
  const [state, action, pending] = useActionState(signOut, { message: "" });
  return (
    <form action={action}>
      <button type="submit" className="cx-btn is-secondary" disabled={pending}>
        <LogOut size={18} aria-hidden="true" />
        {pending ? t("جارٍ إنهاء الجلسة…") : t("تسجيل الخروج")}
      </button>
      {state.message && (
        <p className="field-error" role="alert">
          {t(state.message)}
        </p>
      )}
    </form>
  );
}

// Revalidate restored documents. Server pages/actions remain the authority.
export function SessionGuard({
  role,
  identity,
}: {
  role: AppRole;
  identity?: string;
}) {
  useEffect(() => {
    let pending: AbortController | undefined;
    const hide = () => {
      pending?.abort();
      document.body.style.visibility = "hidden";
    };
    const check = async () => {
      pending?.abort();
      pending = new AbortController();
      const { signal } = pending;
      try {
        const response = await fetch("/api/auth/session", {
          cache: "no-store",
          signal,
        });
        if (signal.aborted) return;
        if (!response.ok) {
          hide();
          window.location.replace("/login?reason=access");
          return;
        }
        const session: { role: AppRole; id?: string } = await response.json();
        if (signal.aborted) return;
        if (identity && session.id !== identity) {
          hide();
          window.location.replace("/login?reason=access");
          return;
        }
        if (session.role !== role) {
          hide();
          window.location.replace(roleHome(session.role));
          return;
        }
        document.body.style.visibility = "";
      } catch {
        if (signal.aborted) return;
        hide();
        window.location.replace("/login?reason=access");
      }
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) {
        hide();
        void check();
      }
    };
    // A normal focus change is not a history restore. Keep the form visible.
    const focus = () => void check();
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", focus);
    return () => {
      pending?.abort();
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("focus", focus);
      document.body.style.visibility = "";
    };
  }, [role, identity]);
  return null;
}
