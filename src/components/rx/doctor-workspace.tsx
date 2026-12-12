"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useI18n } from "@/lib/i18n/client";
import { SessionGuard, SignOutButton } from "@/components/session-controls";
import {
  formPayload, normalizeIsraeliId, EXPERIENCE_BODY_BYTES,
  messages,
  type FormPayload,
  type PrescriberContext,
  type Receipt,
} from "@/lib/experience/contracts";
import { PrescriptionSheet, PrintButton } from "./prescription-sheet";
import {
  Notice,
  Shell,
  api,
  localName,
  clearRequest,
  loadPending, savePending,
} from "./shell";

type Medicine = {
  key: number;
  name: string;
  quantity: string;
  instructions: string;
};
const emptyMedicine = (key: number): Medicine => ({
  key,
  name: "",
  quantity: "",
  instructions: "",
});
const validQuantity = (raw: string) => /^\d+$/.test(raw) && Number(raw) >= 1 && Number(raw) <= 1000000;
const blankPatient = { name: "", identifier: "", notes: "", allergy_test: false };

function pendingKey(context: PrescriberContext) {
  return `rx.issue.pending.${context.doctor_id}.${context.clinic_id}`;
}

export function DoctorWorkspace() {
  const { t, locale } = useI18n();
  const [context, setContext] = useState<PrescriberContext>({
    state: "unauthorized",
  });
  const [loading, setLoading] = useState(true);
  const [patient, setPatient] = useState(blankPatient);
  const [medicines, setMedicines] = useState([emptyMedicine(1)]);
  const next = useRef(2);
  const [review, setReview] = useState<FormPayload | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const request = useRef<string | null>(null);
  const frozen = useRef<FormPayload | null>(null);
  const [copied, setCopied] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let alive = true;
    void api({ operation: "context" }).then((reply) => {
      if (!alive) return;
      const current = reply.result as PrescriberContext | undefined;
      if (current) {
        setContext(current);
        const saved = loadPending<{ requestId: string; payload: FormPayload; doctor: string; clinic: string }>(pendingKey(current));
        if (current.state === "verified" && saved && saved.doctor === current.doctor_id && saved.clinic === current.clinic_id && formPayload(saved.payload)) {
          request.current = saved.requestId;
          frozen.current = saved.payload;
          const { items, name, identifier, notes, allergy_test } = saved.payload;
          setPatient({ name, identifier, notes, allergy_test: allergy_test ?? false });
          setMedicines(items.map((item, i) => ({ key: i + 1, name: item.medication_name, quantity: String(item.quantity), instructions: item.special_instructions })));
          next.current = items.length + 1;
          setReview(saved.payload);
          setSubmitted(true);
          setUncertain(true);
        }
      }
      setLoading(false);
    });

    return () => {
      alive = false;
    };
  }, []);

  const verified = context.state === "verified";
  async function issue() {
    if (!review || busy) return;
    setBusy(true);
    setFeedback("");
    request.current ??= crypto.randomUUID();
    frozen.current ??= review;
    if (!uncertain && !savePending(pendingKey(context), { requestId: request.current, payload: frozen.current, doctor: context.doctor_id, clinic: context.clinic_id })) {
      frozen.current = null; request.current = null;
      setFeedback("rx_storage"); setBusy(false); return;
    }
    setSubmitted(true);
    const reply = await api({
      operation: "issue",
      reviewedDoctorId: context.doctor_id,
      reviewedClinicId: context.clinic_id,
      requestId: request.current,
      payload: frozen.current,
      confirmed: true,
    });
    setBusy(false);
    if (reply.result) {
      setReceipt(reply.result as Receipt);
      if ((reply.result as Receipt).accessCode) clearRequest(pendingKey(context));
      setUncertain(false);
    } else {
      const unsure = uncertain || ["uncertain", "unavailable"].includes(reply.state ?? "");
      setFeedback(reply.state === "validation" ? "rx_issue_invalid" : reply.message ?? messages.unavailable);
      setUncertain(unsure);
      if (!unsure) {
        clearRequest(pendingKey(context));
        request.current = null;
        frozen.current = null;
        setSubmitted(false);
      }
    }
  }
  async function recover() {
    if (!request.current) return;
    setBusy(true);
    const reply = await api({
      operation: "recoverIssue",
      requestId: request.current,
    });
    setBusy(false);
    if (reply.result) {
      setReceipt(reply.result as Receipt);
      if ((reply.result as Receipt).accessCode) clearRequest(pendingKey(context));
      setUncertain(false);
      setFeedback("");
    } else setFeedback(reply.message ?? "rx_no_receipt");
  }
  function prepare(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const payload = formPayload({
      ...patient,
      items: medicines.map((m) => ({
        medication_name: m.name,
        // Legacy clinical columns stay mandatory in the database; the form no longer collects them.
        strength: "-",
        dose: "-",
        frequency: "-",
        duration: "-",
        quantity: validQuantity(m.quantity) ? Number(m.quantity) : NaN,
        special_instructions: m.instructions,
      })),
    });
    if (!payload) {
      setInvalid(true);
      setFeedback("rx_fields");
      return;
    }
    if (new Blob([JSON.stringify(payload)]).size + 512 > EXPERIENCE_BODY_BYTES) { setFeedback("rx_too_large"); return; }
    setInvalid(false);
    setReview(payload);
    setFeedback("");
    requestAnimationFrame(() => heading.current?.focus());
  }
  function restart() {
    clearRequest(pendingKey(context));
    setCopied(false);
    setInvalid(false);
    setReceipt(null);
    setReview(null);
    frozen.current = null;
    request.current = null;
    setSubmitted(false);
    setPatient(blankPatient);
    setMedicines([emptyMedicine(next.current++)]);
    setFeedback("");
  }
  const step = receipt ? 2 : review ? 1 : 0;
  const doctorName = localName(locale, context.doctor_name_he, context.doctor_name_en, context.doctor_name);
  const clinicName = localName(locale, context.clinic_name_he, context.clinic_name_en, context.clinic_name);
  const aside = (
    <aside className="cx-panel cx-aside cx-noprint">
      <dl>
        <dt>{t("rx_context_doctor")}</dt>
        <dd>
          {loading
            ? t("rx_checking")
            : (doctorName ?? t("rx_unverified"))}
        </dd>
        <dt>{t("rx_context_clinic")}</dt>
        <dd>{clinicName ?? "—"}</dd>
        {context.medical_license_number && <><dt>{t("rx_medical_license")}</dt><dd><bdi>{context.medical_license_number}</bdi></dd></>}
        <dt>{t("rx_context_sub")}</dt>
        <dd>
          <span className={`cx-state-pill ${context.entitled ? "" : "is-off"}`}>
            {context.entitled ? t("rx_active") : t("rx_inactive_short")}
          </span>
        </dd>
      </dl>
      {verified && <SignOutButton />}
    </aside>
  );

  return (
    <Shell active="doctor" aside={aside}>
      {verified && (
        <SessionGuard role="doctor" identity={context.doctor_id} />
      )}
      <h1 className="cx-title">{t("rx_doc_title")}</h1>
      <p className="cx-lede cx-noprint">{t("rx_doc_lede")}</p>
      <ol className="cx-steps" aria-label={t("rx_steps_label")}>
        {["rx_step_details", "rx_step_review", "rx_step_receipt"].map(
          (key, i) => (
            <li key={key} aria-current={step === i ? "step" : undefined}>
              {i + 1}. {t(key)}
            </li>
          ),
        )}
      </ol>
      <h2 className="sr-only" ref={heading} tabIndex={-1}>
        {t(receipt ? "rx_receipt_title" : "rx_review_title")}
      </h2>
      {feedback && <Notice tone={uncertain ? "warn" : "error"}>{t(feedback)}</Notice>}
      {!loading && verified && !context.entitled && (
        <Notice tone="warn">{t("rx_inactive")}</Notice>
      )}
      {!receipt && !review && (
        <form onSubmit={prepare} noValidate>
          <section className="cx-panel">
            <h2>{t("rx_patient")}</h2>
            <div className="cx-grid">
              <label className="cx-field" htmlFor="patient-name">
                <span>{t("rx_patient_name")}</span>
                <input
                  id="patient-name"
                  className="cx-input"
                  dir="auto"
                  maxLength={200}
                  autoComplete="off"
                  value={patient.name}
                  aria-invalid={invalid && !patient.name.trim()}
                  onChange={(e) =>
                    setPatient({ ...patient, name: e.target.value })
                  }
                />
                {invalid && !patient.name.trim() && <small>{t("rx_required")}</small>}
              </label>
              <label className="cx-field" htmlFor="patient-id">
                <span>{t("rx_national_id")}</span>
                <input
                  id="patient-id"
                  className="cx-input cx-ltr cx-mono"
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={12}
                  aria-invalid={invalid && !normalizeIsraeliId(patient.identifier)}
                  value={patient.identifier}
                  onChange={(e) =>
                    setPatient({ ...patient, identifier: e.target.value })
                  }
                />
                {invalid && !normalizeIsraeliId(patient.identifier) && <small>{t("rx_id_error")}</small>}
                <small className="cx-hint">{t("rx_id_help")}</small>
              </label>
            </div>
            <label className="cx-check" htmlFor="allergy-test">
              <input
                id="allergy-test"
                type="checkbox"
                checked={patient.allergy_test}
                onChange={(e) =>
                  setPatient({ ...patient, allergy_test: e.target.checked })
                }
              />
              <span>{t("rx_allergy_check")}</span>
            </label>
            <small className="cx-hint">{t("rx_allergy_help")}</small>
          </section>
          <section className="cx-panel">
            <h2>{t("rx_medications")}</h2>
            {medicines.map((m, i) => (
              <fieldset className="cx-med" key={m.key}>
                <legend>
                  {t("rx_med_n")} {i + 1}
                </legend>
                <div className="cx-med-grid">
                  <label
                    className="cx-field is-wide"
                    htmlFor={`med-${m.key}-name`}
                  >
                    <span>{t("rx_med_name")}</span>
                    <input
                      id={`med-${m.key}-name`}
                      className="cx-input"
                      dir="auto"
                      maxLength={200}
                      aria-invalid={invalid && !m.name.trim()}
                      value={m.name}
                      onChange={(e) =>
                        setMedicines((rows) =>
                          rows.map((row) =>
                            row.key === m.key
                              ? { ...row, name: e.target.value }
                              : row,
                          ),
                        )
                      }
                    />
                    {invalid && !m.name.trim() && <small>{t("rx_required")}</small>}
                  </label>
                  <label
                    className="cx-field"
                    htmlFor={`med-${m.key}-quantity`}
                  >
                    <span>{t("rx_med_quantity")}</span>
                    <input
                      id={`med-${m.key}-quantity`}
                      className="cx-input cx-ltr"
                      inputMode="numeric"
                      maxLength={7}
                      aria-invalid={invalid && !validQuantity(m.quantity)}
                      value={m.quantity}
                      onChange={(e) =>
                        setMedicines((rows) =>
                          rows.map((row) =>
                            row.key === m.key
                              ? { ...row, quantity: e.target.value }
                              : row,
                          ),
                        )
                      }
                    />
                    {invalid && !validQuantity(m.quantity) && <small>{t("rx_qty_error")}</small>}
                  </label>
                  <label
                    className="cx-field is-wide"
                    htmlFor={`med-${m.key}-instructions`}
                  >
                    <span>{t("rx_med_instructions")}</span>
                    <input
                      id={`med-${m.key}-instructions`}
                      className="cx-input"
                      dir="auto"
                      maxLength={2000}
                      value={m.instructions}
                      onChange={(e) =>
                        setMedicines((rows) =>
                          rows.map((row) =>
                            row.key === m.key
                              ? { ...row, instructions: e.target.value }
                              : row,
                          ),
                        )
                      }
                    />
                  </label>
                </div>
                {medicines.length > 1 && (
                  <button
                    type="button"
                    className="cx-btn is-quiet"
                    onClick={() =>
                      setMedicines((rows) =>
                        rows.filter((row) => row.key !== m.key),
                      )
                    }
                  >
                    {t("rx_remove")} {i + 1}
                  </button>
                )}
              </fieldset>
            ))}
            <button
              type="button"
              className="cx-btn is-secondary"
              disabled={medicines.length >= 30}
              onClick={() =>
                setMedicines((rows) => [...rows, emptyMedicine(next.current++)])
              }
            >
              + {t("rx_add_med")}
            </button>
          </section>
          <section className="cx-panel">
            <label className="cx-field" htmlFor="notes">
              <span>{t("rx_notes")}</span>
              <textarea
                id="notes"
                className="cx-textarea"
                dir="auto"
                maxLength={4000}
                value={patient.notes}
                onChange={(e) =>
                  setPatient({ ...patient, notes: e.target.value })
                }
              />
            </label>
          </section>
          <div className="cx-actions">
            <button className="cx-btn" type="submit">
              {t("rx_review_btn")}
            </button>
          </div>
        </form>
      )}
      {review && !receipt && (
        <section className="cx-panel">
          <h2>{t("rx_review_title")}</h2>
          <p className="cx-hint">{t("rx_review_note")}</p>
          <dl className="cx-dl">
            <dt>{t("rx_patient")}</dt>
            <dd>{review.name}</dd>
            <dt>{t("rx_national_id")}</dt>
            <dd>
              <bdi className="cx-mono">{review.identifier}</bdi>
            </dd>
            <dt>{t("rx_prescriber")}</dt>
            <dd>
              {doctorName ?? t("rx_unverified")} ·{" "}
              {clinicName ?? "—"}
            </dd>
            {context.medical_license_number && <><dt>{t("rx_medical_license")}</dt><dd><bdi>{context.medical_license_number}</bdi></dd></>}
            <dt>{t("rx_allergy_test")}</dt>
            <dd className="cx-allergy-review">
              {t(review.allergy_test ? "rx_allergy_yes" : "rx_allergy_no")}
            </dd>
          </dl>
          {review.items.map((m, i) => (
            <div className="cx-med-row" key={i}>
              <strong>
                {i + 1}.{" "}
                <bdi>{m.medication_name}</bdi>
              </strong>
              <span>
                {t("rx_qty")} {m.quantity}
              </span>
              {m.special_instructions && <div>{m.special_instructions}</div>}
            </div>
          ))}
          {review.notes && <p>{review.notes}</p>}
          {uncertain && <Notice tone="warn">{t("rx_uncertain")}</Notice>}
          <div className="cx-actions">
            <button
              className="cx-btn is-secondary"
              disabled={busy || uncertain || submitted}
              onClick={() => setReview(null)}
            >
              {t("rx_edit")}
            </button>
            <button
              className="cx-btn"
              disabled={busy || !verified || !context.entitled}
              onClick={issue}
            >
              {busy
                ? t("rx_issuing")
                : uncertain
                  ? t("rx_retry_same")
                  : t("rx_issue")}
            </button>
            {uncertain && (
              <button
                className="cx-btn is-secondary"
                disabled={busy}
                onClick={recover}
              >
                {t("rx_recover_issue")}
              </button>
            )}
          </div>
        </section>
      )}
      {receipt && (
        <section className="cx-panel" aria-live="polite">
          <Notice tone="ok">
            <strong>{t("rx_receipt_title")}</strong>
          </Notice>
          {!receipt.accessCode && <Notice tone="warn">{t("rx_code_missing")}</Notice>}
          {review && (
            <PrescriptionSheet
              data={{
                clinic: clinicName ?? receipt.clinic_name,
                doctor: doctorName ?? receipt.doctor_name,
                medicalLicense: receipt.medical_license_number,
                issuedAt: receipt.issued_at,
                expiresAt: receipt.expires_at,
                patientName: review.name,
                patientId: review.identifier,
                items: review.items,
                notes: review.notes,
                allergyTest: review.allergy_test ?? null,
                code: receipt.accessCode,
              }}
            />
          )}
          <p className="cx-hint cx-noprint">{t("rx_code_help")}</p>
          <p className="cx-hint cx-noprint">{t("rx_pdf_hint")}</p>
          <div className="cx-actions">
            {receipt.accessCode && <button className="cx-btn is-secondary" aria-live="polite" onClick={async () => {
              try { await navigator.clipboard.writeText(receipt.accessCode!); setCopied(true); }
              catch { setFeedback("rx_copy_error"); }
            }}>{t(copied ? "rx_copied" : "rx_copy")}</button>}
            <PrintButton />
            {!receipt.accessCode && (
              <button
                className="cx-btn is-secondary"
                disabled={busy}
                onClick={recover}
              >
                {t("rx_recover_issue")}
              </button>
            )}
            <button className="cx-btn" onClick={restart}>
              {t("rx_new")}
            </button>
          </div>
        </section>
      )}
    </Shell>
  );
}
