import Link from "next/link";
import { notFound } from "next/navigation";
import { getI18n } from "@/lib/i18n/server";
import { requireRole } from "@/lib/auth/server";
import { prescriptionDetail } from "@/lib/admin/data";
import { UUID } from "@/lib/drafts/validation";
import { PrescriptionSheet, PrintButton, type SheetData } from "@/components/rx/prescription-sheet";

export default async function AdminPrescriptionPage({ params }: { params: Promise<{ id: string }> }) {
  await requireRole("admin");
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const [rx, { t, locale }] = await Promise.all([prescriptionDetail(id), getI18n()]);
  if (!rx) notFound();
  const status = rx.complete ? "dispensed" :
    rx.status === "draft" || rx.status === "cancelled" || rx.status === "expired" ? rx.status :
    rx.history?.length ? "partial" : undefined;

  const sheet: SheetData = {
    clinic: (locale === "he" ? rx.clinic_name_he : rx.clinic_name_en) ?? rx.clinic_name,
    doctor: (locale === "he" ? rx.doctor_name_he : rx.doctor_name_en) ?? rx.doctor_name,
    medicalLicense: rx.medical_license_number,
    patientName: rx.patient_name,
    patientId: rx.patient_id,
    items: rx.items,
    notes: rx.notes ?? undefined,
    issuedAt: rx.issued_at ?? undefined,
    expiresAt: rx.expires_at ?? undefined,
    dispensedAt: rx.dispensed_at ?? undefined,
    status,
    history: rx.history,
    allergyTest: rx.allergy_test_done,
    cancellation: rx.cancellation,
  };
  return (
    <>
      <div className="rx-admin-actions cx-noprint">
        <Link href="/admin/prescriptions" className="cx-btn is-secondary">{t("admin_prescriptions")}</Link>
        <PrintButton />
      </div>
      <section className="cx-panel"><PrescriptionSheet data={sheet} /></section>
    </>
  );
}
