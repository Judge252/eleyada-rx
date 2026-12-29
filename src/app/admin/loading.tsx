"use client";
import { useI18n } from "@/lib/i18n/client";

// Shown at once on every admin page change, while the server loads the data.
export default function Loading() {
  const { t } = useI18n();
  return <p className="cx-hint" role="status">{t("rx_loading")}</p>;
}
