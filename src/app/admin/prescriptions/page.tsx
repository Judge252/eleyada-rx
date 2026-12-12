import { doctorDirectory } from "@/lib/admin/data";
import { getI18n } from "@/lib/i18n/server";
import { PrescriptionSearch } from "./search";

export default async function PrescriptionsPage() {
  const [directory, { t }] = await Promise.all([doctorDirectory(), getI18n()]);
  return <><h1 className="cx-title">{t("admin_prescriptions")}</h1><PrescriptionSearch directory={directory} /></>;
}
