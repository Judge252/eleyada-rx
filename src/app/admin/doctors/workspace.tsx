"use client";

import { startTransition, useActionState, useId, useState } from "react";
import { useI18n } from "@/lib/i18n/client";
import { localName, Notice } from "@/components/rx/shell";
import { manageDoctor } from "@/lib/admin/actions";
import type { AdminState, Clinic, Directory, Doctor } from "@/lib/admin/types";

function Outcome({ state }: { state: AdminState }) {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(false);
  if (state.error) return <Notice tone="error">{t(state.error)}</Notice>;
  if (state.password && !dismissed) return (
    <div className="rx-admin-secret" role="status">
      <strong>{t("admin_handover")}</strong>
      <output dir="ltr">{state.password}</output>
      <button type="button" className="cx-btn is-secondary" onClick={() => setDismissed(true)}>{t("admin_hide")}</button>
    </div>
  );
  return (state.success || dismissed) && <Notice tone="ok">{t(state.success ?? "admin_saved")}</Notice>;
}

function DoctorForm({ clinics, doctor }: { clinics: Clinic[]; doctor?: Doctor }) {
  const { t, locale } = useI18n();
  const clinicOptions = useId();
  const clinic = clinics.find(item => item.id === doctor?.clinic_id);
  const [state, submit, pending] = useActionState(async (_previous: AdminState, form: HTMLFormElement) => {
    const result = await manageDoctor(new FormData(form));
    if (!doctor && result.password) form.reset();
    return result;
  }, {});
  return (
    <form onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      startTransition(() => submit(form));
    }}>
      <fieldset className="rx-admin-fields" disabled={pending}>
        <legend className="sr-only">{t(doctor ? "admin_edit" : "admin_create")}</legend>
        <input type="hidden" name="operation" value={doctor ? "edit" : "create"} />
        {doctor && <input type="hidden" name="id" value={doctor.id} />}
        {!doctor && <label className="cx-field">{t("admin_username")}
          <input name="username" className="cx-input" dir="ltr" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]{2,31}" maxLength={32} required />
        </label>}
        <label className="cx-field">{t("admin_name_he")}
          <input name="he" defaultValue={doctor?.name_he ?? ""} className="cx-input" dir="rtl" maxLength={160} required />
        </label>
        <label className="cx-field">{t("admin_name_en")}
          <input name="en" defaultValue={doctor?.name_en ?? ""} className="cx-input" dir="ltr" maxLength={160} required />
        </label>
        <label className="cx-field">{t("rx_medical_license")}
          <input name="license" defaultValue={doctor?.license ?? ""} className="cx-input" dir="ltr" inputMode="numeric" maxLength={32} pattern="[0-9]{1,32}" required />
        </label>
        <label className="cx-field">{t("rx_context_clinic")}
          <input name="clinic" defaultValue={clinic?.name ?? ""} list={clinicOptions}
            className="cx-input" dir="auto" placeholder={t("admin_type_clinic")} maxLength={160} required />
          <datalist id={clinicOptions}>
            {clinics.filter(item => item.active || item.id === doctor?.clinic_id).map(item =>
              <option key={item.id} value={item.name} label={localName(locale, item.name_he, item.name_en, item.name) ?? undefined} />
            )}
          </datalist>
        </label>
        <div className="rx-admin-actions"><button className="cx-btn">{t(doctor ? "admin_save" : "admin_create")}</button></div>
      </fieldset>
      <Outcome state={pending ? {} : state} key={state.handoverId ?? "profile"} />
    </form>
  );
}

function AccountActions({ doctor }: { doctor: Doctor }) {
  const { t } = useI18n();
  const [state, submit, pending] = useActionState((_previous: AdminState, data: FormData) => manageDoctor(data), {});
  return (
    <form action={submit}>
      <input type="hidden" name="id" value={doctor.id} />
      <div className="rx-admin-actions">
        <button className="cx-btn is-secondary" name="operation" value={doctor.active ? "deactivate" : "activate"} disabled={pending}>
          {t(doctor.active ? "admin_deactivate" : "admin_activate")}
        </button>
        <button className="cx-btn is-secondary" name="operation" value="reset" disabled={pending}
          onClick={event => { if (!window.confirm(t("admin_reset_confirm"))) event.preventDefault(); }}>
          {t("admin_reset")}
        </button>
      </div>
      <Outcome state={pending ? {} : state} key={state.handoverId ?? "account"} />
    </form>
  );
}

export function DoctorDirectory({ directory }: { directory: Directory }) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState("");
  const visible = directory.doctors.filter(doctor =>
    [doctor.username, doctor.name, doctor.name_en, doctor.name_he, doctor.license].some(field =>
      field?.toLowerCase().includes(query.trim().toLowerCase())));
  return (
    <>
      <details className="cx-panel rx-admin-create">
        <summary>{t("admin_create")}</summary>
        <DoctorForm clinics={directory.clinics} />
      </details>
      <label className="cx-field rx-admin-filter">{t("admin_filter_doctors")}
        <input className="cx-input" type="search" value={query} onChange={event => setQuery(event.target.value)} />
      </label>
      <div className="rx-admin-list">
        {visible.length === 0 && <p>{t("admin_no_doctors")}</p>}
        {visible.map(doctor => {
          const clinic = directory.clinics.find(item => item.id === doctor.clinic_id);
          return (
            <details key={doctor.id} className="rx-admin-row">
              <summary>
                <span><strong><bdi>{localName(locale, doctor.name_he, doctor.name_en, doctor.name)}</bdi></strong><small><bdi>{doctor.username}</bdi></small></span>
                <span>{localName(locale, clinic?.name_he, clinic?.name_en, clinic?.name)}</span>
                <span><small>{t("rx_medical_license")}</small><bdi>{doctor.license ?? "—"}</bdi></span>
                <span className="cx-state-pill">{t(!doctor.active ? "admin_inactive" : doctor.pending ? "admin_pending" : "admin_active")}</span>
              </summary>
              <div className="rx-admin-row-body">
                <DoctorForm clinics={directory.clinics} doctor={doctor} />
                <AccountActions doctor={doctor} />
              </div>
            </details>
          );
        })}
      </div>
    </>
  );
}
