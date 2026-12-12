export const EXPERIENCE_BODY_BYTES = 512 * 1024;
import {
  object,
  UUID,
  validateDraft,
  type DraftItem,
} from "../drafts/validation";

export type FormPayload = {
  name: string;
  identifier: string;
  notes: string;
  items: DraftItem[];
  // Has the patient had an allergy test? Absent only from older clients (stored as "not recorded").
  allergy_test?: boolean;
};
export type PrescriberContext = {
  state: "verified" | "unauthorized";
  doctor_id?: string;
  doctor_name?: string;
  clinic_id?: string;
  clinic_name?: string;
  doctor_name_he?: string | null;
  doctor_name_en?: string | null;
  clinic_name_he?: string | null;
  clinic_name_en?: string | null;
  medical_license_number?: string | null;
  entitled?: boolean;
};
export type Receipt = {
  id: string;
  issued_at?: string;
  expires_at?: string;
  doctor_name?: string;
  clinic_name?: string;
  prescription_id?: string;
  accessCode?: string;
  medical_license_number?: string | null;
  state?: string;
  dispensed_at?: string;
  replayed?: boolean;
};
export type Selection = {
  prescription_id: string;
  lookup_id: string;
  patient: { name: string };
  items: DraftItem[];
  issued_at: string;
  expires_at: string;
};
// Israel-only release: the issuing country and document type are fixed server-side (IL / national ID).
// Exactly nine digits; Arabic-Indic/Persian digits map to ASCII; leading zeros kept as a string.
// No checksum: no authoritative Israeli source was verified for one (see docs/REDESIGN_HANDOFF.md).
export function normalizeIsraeliId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const id = value
    .replace(/^ +| +$/g, "")
    .replace(/[٠-٩۰-۹]/g, (c) =>
      String(c.charCodeAt(0) - (c <= "٩" ? 1632 : 1776)),
    );
  return /^[0-9]{9}$/.test(id) ? id : null;
}
// Patient-held access code: six digits (Arabic-Indic/Persian digits converted), or the older long RX1 reference.
export function normalizeAccessCode(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 80) return null;
  const code = value
    .replace(/[ -]/g, "")
    .toUpperCase()
    .replace(/[٠-٩۰-۹]/g, (c) =>
      String(c.charCodeAt(0) - (c <= "٩" ? 1632 : 1776)),
    );
  return /^[0-9]{6}$/.test(code) ||
    /^RX1K1[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{32}$/.test(code)
    ? code
    : null;
}
export function lookupInput(value: unknown) {
  if (!object(value)) return null;
  const identifier = normalizeIsraeliId(value.identifier);
  const code = normalizeAccessCode(value.code);
  return identifier && code ? { identifier, code } : null;
}
export function formPayload(value: unknown): FormPayload | null {
  if (
    !object(value) ||
    !["identifier,items,name,notes", "allergy_test,identifier,items,name,notes"].includes(
      Object.keys(value).sort().join(),
    ) ||
    ("allergy_test" in value && typeof value.allergy_test !== "boolean")
  )
    return null;
  const identifier = normalizeIsraeliId(value.identifier);
  const draft = validateDraft({
    requestId: "00000000-0000-4000-8000-000000000001",
    prescriptionId: null,
    expectedUpdatedAt: null,
    patient: { name: value.name, patient_identifier: "" },
    doctorNotes: value.notes,
    items: value.items,
  });
  if (!identifier || !draft.data || !("name" in draft.data.patient)) return null;
  return {
    identifier,
    name: draft.data.patient.name,
    notes: draft.data.doctorNotes,
    items: draft.data.items,
    ...(typeof value.allergy_test === "boolean" ? { allergy_test: value.allergy_test } : {}),
  };
}
export function validRequestId(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

// Pharmacy name as typed at the counter (unverified display text, stored with each fill).
export function pharmacyLabel(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  return label.length >= 2 && label.length <= 120 && !/[\u0000-\u001f\u007f]/.test(label)
    ? label
    : null;
}
export type FillItem = { item_id: string; quantity: number };
// One fill: what this pharmacy hands out now (1..50 distinct medications, whole positive quantities).
// Remaining quantities are enforced again in the database under the prescription lock.
export function fillInput(value: Record<string, unknown>) {
  const label = pharmacyLabel(value.pharmacyLabel);
  const items = value.items;
  if (
    !label ||
    !validRequestId(value.requestId) ||
    !validRequestId(value.lookupId) ||
    !validRequestId(value.prescriptionId) ||
    !Array.isArray(items) ||
    items.length < 1 ||
    items.length > 50
  )
    return null;
  const clean: FillItem[] = [];
  for (const item of items) {
    if (
      !object(item) ||
      Object.keys(item).sort().join() !== "item_id,quantity" ||
      !validRequestId(item.item_id) ||
      typeof item.quantity !== "number" ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > 1000000
    )
      return null;
    clean.push({ item_id: item.item_id, quantity: item.quantity });
  }
  if (new Set(clean.map((i) => i.item_id)).size !== clean.length) return null;
  return {
    requestId: value.requestId,
    lookupId: value.lookupId,
    prescriptionId: value.prescriptionId,
    items: clean,
    pharmacyLabel: label,
  };
}
export type FillHistoryEntry = {
  at: string;
  pharmacy: string | null;
  self_reported?: boolean;
  complete: boolean;
  items: { medication_name: string; quantity: number }[];
};
export type FillReceipt = {
  state: "partial" | "dispensed";
  id: string;
  prescription_id: string;
  filled_at: string;
  dispensed_at: string;
  pharmacy_label: string;
  completes: boolean;
  items: { item_id: string; medication_name: string; quantity: number }[];
  replayed?: boolean;
};
export const messages = {
  unauthorized: "يلزم حساب معتمد وجلسة نشطة. أعد التحقق من هويتك.",
  inactive: "الإصدار غير متاح: يلزم تفعيل اشتراك العيادة.",
  validation: "rx_msg_validation",
  notFound: "rx_msg_not_found",
  throttled: "طلبات كثيرة. انتظر قليلًا قبل المحاولة مجددًا.",
  conflict: "تغيّرت الوصفة أو الطلب. راجع الحالة قبل المتابعة.",
  unavailable: "الخدمة غير متاحة حاليًا. لم يُؤكَّد تنفيذ العملية.",
  uncertain:
    "لم نتأكد من النتيجة. استرجع الإيصال أو أعد نفس الطلب؛ لا تبدأ طلبًا جديدًا.",
};
