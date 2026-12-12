"use client";

import { useActionState, useRef, startTransition } from "react";
import Link from "next/link";
import { useI18n } from "@/lib/i18n/client";
import { formatDate, localName, Notice } from "@/components/rx/shell";
import { findPrescriptions } from "@/lib/admin/actions";
import type { Directory } from "@/lib/admin/types";

export function PrescriptionSearch({ directory }: { directory: Directory }) {
  const { t, locale } = useI18n();
  const [state, find, pending] = useActionState(findPrescriptions, {});
  const form = useRef<HTMLFormElement>(null);
  const filters = useRef<FormData | null>(null);
  function search(offset: number, previous = false) {
    if (!form.current) return;
    if (!previous) filters.current = new FormData(form.current);
    if (!filters.current) return;
    const data = new FormData();
    for (const [key, value] of filters.current) data.set(key, value);
    data.set("offset", String(offset));
    startTransition(() => find(data));
  }
  return (
    <>
      <form ref={form} className="cx-panel" onSubmit={event => { event.preventDefault(); search(0); }}>
        <fieldset className="rx-admin-fields" disabled={pending}>
          <legend className="sr-only">{t("admin_search")}</legend>
          <label className="cx-field">{t("admin_reference")}
            <input name="reference" dir="ltr" className="cx-input" maxLength={80} autoComplete="off" />
          </label>
          <label className="cx-field">{t("admin_exact_patient")}
            <input name="patient" dir="ltr" className="cx-input" inputMode="numeric" maxLength={12} autoComplete="off" />
          </label>
          <label className="cx-field">{t("admin_doctor")}
            <select name="doctor" className="cx-input"><option value="">{t("admin_all")}</option>
              {directory.doctors.map(d => <option value={d.id} key={d.id}>{localName(locale, d.name_he, d.name_en, d.name)}</option>)}
            </select>
          </label>
          <label className="cx-field">{t("rx_context_clinic")}
            <select name="clinic" className="cx-input"><option value="">{t("admin_all")}</option>
              {directory.clinics.map(c => <option value={c.id} key={c.id}>{localName(locale, c.name_he, c.name_en, c.name)}</option>)}
            </select>
          </label>
          <label className="cx-field">{t("admin_from")}<input name="from" type="date" className="cx-input" /></label>
          <label className="cx-field">{t("admin_to")}<input name="to" type="date" className="cx-input" /></label>
          <label className="cx-field">{t("admin_status")}
            <select name="status" className="cx-input"><option value="">{t("admin_all")}</option>
              {["draft","issued","cancelled","expired","partial","dispensed"].map(value => <option key={value} value={value}>{t("admin_status_" + value)}</option>)}
            </select>
          </label>
          <div className="rx-admin-actions"><button className="cx-btn">{t(pending ? "rx_finding" : "admin_search")}</button></div>
        </fieldset>
        <p className="cx-hint">{t("admin_search_help")}</p>
      </form>
      {state.error && <Notice tone="error">{t(state.error)}</Notice>}
      {state.prescriptions?.length === 0 && <p role="status">{t("admin_no_prescriptions")}</p>}
      {!!state.prescriptions?.length && <div className="rx-admin-list">
        {state.prescriptions.slice(0,50).map(rx => {
          const doctor = directory.doctors.find(d => d.id === rx.doctor_id);
          const clinic = directory.clinics.find(c => c.id === rx.clinic_id);
          return <Link key={rx.id} href={"/admin/prescriptions/" + rx.id} prefetch={false} className="rx-admin-result">
            <strong>{localName(locale, doctor?.name_he, doctor?.name_en, doctor?.name) ?? "—"}</strong>
            <span>{localName(locale, clinic?.name_he, clinic?.name_en, clinic?.name) ?? "—"}</span>
            <bdi>{rx.masked_id ?? "—"}</bdi><time>{formatDate(rx.issued_at ?? rx.created_at, locale)}</time>
            <span>{t("admin_status_" + rx.status)}</span>
          </Link>;
        })}
        <div className="rx-admin-actions">
          {!!state.offset && <button className="cx-btn is-secondary" disabled={pending} onClick={() => search(state.offset! - 50, true)}>{t("admin_previous")}</button>}
          {state.prescriptions.length > 50 && <button className="cx-btn is-secondary" disabled={pending} onClick={() => search((state.offset ?? 0) + 50, true)}>{t("admin_next")}</button>}
        </div>
      </div>}
    </>
  );
}
