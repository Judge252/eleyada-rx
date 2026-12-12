import { doctorDirectory } from "@/lib/admin/data";
import { getI18n } from "@/lib/i18n/server";
import { DoctorDirectory } from "./workspace";

export default async function DoctorsPage() {
  const [directory, { t }] = await Promise.all([doctorDirectory(), getI18n()]);
  return <><h1 className="cx-title">{t("admin_doctors")}</h1><DoctorDirectory directory={directory} /></>;
}
