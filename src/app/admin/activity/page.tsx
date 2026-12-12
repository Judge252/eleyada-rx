import Link from "next/link";
import { activity, doctorDirectory } from "@/lib/admin/data";
import { getI18n } from "@/lib/i18n/server";

export default async function ActivityPage({ searchParams }: { searchParams: Promise<{ page?: string }> }) {
  const page = Math.max(1, Math.min(100000, Number((await searchParams).page) || 1));
  const [events, directory, { t, locale }] = await Promise.all([activity((Math.floor(page) - 1) * 50), doctorDirectory(), getI18n()]);
  const labels: Record<string, string> = {
    "prescriptions.insert": "admin_event_draft_created", "prescriptions.delete": "admin_event_draft_deleted",
    "prescriptions.update": "admin_event_prescription_update",
    "prescriptions.reference_retrieved": "admin_event_reference_retrieved",
    "prescriptions.short_code_retrieved": "admin_event_reference_retrieved",
    "prescription_items.insert": "admin_event_item_added", "prescription_items.delete": "admin_event_item_removed",
    "prescription_items.update": "admin_event_item_updated",
  };
  function describe(key: string, value: unknown): string {
    if (key === "clinic") return directory.clinics.find(c => c.id === value)?.name ?? (String(value ?? "—"));
    if (typeof value === "boolean") return t(value ? "admin_yes" : "admin_no");
    if (key === "pharmacy" && value === null) return t("rx_hist_unknown_pharmacy");
    if (key === "old_status" || key === "new_status") return t("admin_status_" + String(value));
    return String(value ?? "—");
  }
  return (
    <>
      <h1 className="cx-title">{t("admin_activity")}</h1>
      <p className="cx-hint">{t("admin_history_gaps")}</p>
      <ol className="rx-admin-timeline">
        {events.slice(0, 50).map(entry => {
          const before = entry.changes.before as Record<string, unknown> | undefined;
          const after = entry.changes.after as Record<string, unknown> | undefined;
          const fields = Object.entries(after ?? entry.changes).filter(([key, value]) =>
            key !== "quantities" && key !== "self_reported" && (!before || before[key] !== value));
          const units = entry.changes.quantities as { quantity: number }[] | undefined;
          const eventKey = labels[entry.event] ?? "admin_event_" + entry.event;
          const eventLabel = t(eventKey);
          return <li key={entry.id}>
            <div><strong>{eventLabel === eventKey ? t("admin_event_other") : eventLabel}</strong>
              <p><bdi>{entry.actor_name ?? entry.actor_id ??
                t(entry.changes.self_reported ? "admin_public_actor" : "admin_unknown_actor")}</bdi></p>
              {entry.subject_id && <small><bdi>{entry.subject_id}</bdi></small>}
            </div>
            <time dateTime={entry.at}>{new Date(entry.at).toLocaleString(locale === "he" ? "he-IL" : "en-GB", { timeZone: "Asia/Jerusalem" })}</time>
            {(fields.length > 0 || units || entry.changes.self_reported === true) && <dl>
              {fields.map(([key, value]) => <div key={key}><dt>{t("admin_field_" + key)}</dt>
                <dd><bdi>{before && describe(key, before[key]) + " → "}{describe(key, value)}</bdi></dd></div>)}
              {entry.changes.self_reported === true && <div><dt>{t("admin_source")}</dt><dd>{t("rx_self_reported")}</dd></div>}
              {units && <div><dt>{t("rx_qty")}</dt><dd>{units.map(item => item.quantity).join(", ")}</dd></div>}
            </dl>}
          </li>;
        })}
      </ol>
      {!events.length && <p>{t("admin_no_activity")}</p>}
      <div className="rx-admin-actions">
        {page > 1 && <Link className="cx-btn is-secondary" href={"/admin/activity?page=" + (page - 1)}>{t("admin_previous")}</Link>}
        {events.length > 50 && <Link className="cx-btn is-secondary" href={"/admin/activity?page=" + (page + 1)}>{t("admin_next")}</Link>}
      </div>
    </>
  );
}
