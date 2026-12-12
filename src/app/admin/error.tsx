"use client";

import { useI18n } from "@/lib/i18n/client";
import { Notice } from "@/components/rx/shell";

export default function AdminError({ reset }: { reset: () => void }) {
  const { t } = useI18n();
  return <><Notice tone="error">{t("admin_failed")}</Notice>
    <button className="cx-btn is-secondary" onClick={reset}>{t("rx_retry_same")}</button></>;
}
