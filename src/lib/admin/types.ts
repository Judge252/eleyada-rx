import type { SheetData } from "@/components/rx/prescription-sheet";

export type Clinic = { id: string; name: string; name_he: string | null; name_en: string | null; active: boolean };
export type Doctor = {
  id: string; name: string; name_he: string | null; name_en: string | null;
  username: string; license: string | null; clinic_id: string | null; active: boolean; pending: boolean;
};
export type Directory = { doctors: Doctor[]; clinics: Clinic[] };
export type PrescriptionSummary = {
  id: string; status: string; doctor_id: string; clinic_id: string; masked_id: string | null;
  issued_at: string | null; created_at: string;
};
export type PrescriptionDetail = {
  id: string; status: string; issued_at: string | null; created_at: string; expires_at: string | null;
  doctor_name: string; doctor_name_he: string | null; doctor_name_en: string | null;
  clinic_name: string; clinic_name_he: string | null; clinic_name_en: string | null;
  patient_name: string; patient_id: string; notes: string | null; allergy_test_done: boolean | null;
  items: SheetData["items"]; history: SheetData["history"]; medical_license_number: string | null;
  complete: boolean; dispensed_at: string | null;
  cancellation: { at: string; reason: string; actor: string } | null;
};
export type AdminEvent = {
  id: string; at: string; actor_id: string | null; actor_name: string | null;
  event: string; subject_id: string | null; changes: Record<string, unknown>;
};
export type AdminState = {
  error?: string; success?: string; password?: string; handoverId?: string;
  prescriptions?: PrescriptionSummary[]; offset?: number;
};
