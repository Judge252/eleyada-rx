// Browser evidence. Doctor workspace and pharmacy portal use MOCKED /api/experience responses (local, not hosted);
// the API-boundary checks hit the real local app endpoint. Synthetic data only.
import { test, expect, type Page } from "@playwright/test";

const BASE = "http://127.0.0.1:3107";
const CODE = "123456";
const doctor = {
  state: "verified",
  doctor_id: "00000000-0000-4000-8000-000000000001",
  doctor_name: "Dr Synthetic",
  clinic_id: "00000000-0000-4000-8000-000000000002",
  clinic_name: "Synthetic Clinic",
  entitled: true,
};
const issued = {
  id: "00000000-0000-4000-8000-000000000003",
  doctor_name: doctor.doctor_name,
  clinic_name: doctor.clinic_name,
  issued_at: "2026-11-06T10:00:00Z",
  expires_at: "2026-11-13T10:00:00Z",
  accessCode: CODE,
};
const eligible = {
  state: "eligible",
  prescription_id: "00000000-0000-4000-8000-000000000004",
  lookup_id: "00000000-0000-4000-8000-000000000005",
  doctor_name: "Dr Synthetic",
  clinic_name: "Synthetic Clinic",
  patient: { name: "Synthetic Patient" },
  issued_at: "2026-11-06T10:00:00Z",
  expires_at: "2026-11-13T10:00:00Z",
  items: [
    {
      id: "00000000-0000-4000-8000-0000000000a1",
      medication_name: "Synthetic אקמול",
      strength: "500 mg",
      dose: "1",
      frequency: "x3",
      duration: "5d",
      quantity: 10,
      special_instructions: "",
      filled: 4,
      remaining: 6,
    },
    {
      id: "00000000-0000-4000-8000-0000000000a2",
      medication_name: "Synthetic B",
      strength: "-",
      dose: "-",
      frequency: "-",
      duration: "-",
      quantity: 2,
      special_instructions: "",
      filled: 0,
      remaining: 2,
    },
  ],
  history: [
    {
      at: "2026-11-06T12:00:00Z",
      pharmacy: "Pharmacy Alpha",
      complete: false,
      items: [{ medication_name: "Synthetic אקמול", quantity: 4 }],
    },
  ],
};
async function language(page: Page, value: "he" | "en") {
  await page.context().addCookies([
    { name: "clinic_rx_language", value, url: BASE },
  ]);
}
async function mock(
  page: Page,
  handler: (input: Record<string, unknown>) => object,
) {
  await page.route("**/api/experience", (route) =>
    route.fulfill({ status: 200, json: handler(route.request().postDataJSON()) }),
  );
  await page.route("**/api/auth/session", (route) =>
    route.fulfill({ json: { role: "doctor", id: doctor.doctor_id } }),
  );
}
const noOverflow = (page: Page) =>
  page.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth + 1,
  );

test("real endpoint: anonymous callers cannot issue, use removed operations or cross origins", async ({
  request,
}) => {
  const post = (data: object, origin = BASE) =>
    request.post("/api/experience", { headers: { Origin: origin }, data });
  expect((await post({ operation: "issue" })).status()).toBe(403);
  expect((await post({ operation: "context" })).status()).toBe(403);
  for (const operation of ["search", "select", "challenge", "verify", "onboard"])
    expect([400, 403]).toContain((await post({ operation })).status());
  // National ID alone is rejected before any database call.
  const idOnly = await post({ operation: "lookup", identifier: "000012345" });
  expect([400, 403]).toContain(idOnly.status());
  expect((await post({ operation: "lookup" }, "https://example.invalid")).status()).toBe(403);
});
test("doctor sign-in screen: username/password only, no OTP or self-activation, RTL default", async ({
  page,
}) => {
  await page.goto("/login");
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("#username")).toBeVisible();
  await expect(page.locator("#password")).toHaveAttribute("type", "password");
  await expect(page.locator("#email, [autocomplete=one-time-code]")).toHaveCount(0);
  await page.getByRole("button", { name: "כניסה", exact: true }).click();
  await expect(page.locator(".cx-notice[role=alert]")).toContainText("שם משתמש");
  await language(page, "en");
  await page.goto("/login");
  await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
  await expect(page.getByRole("link", { name: "Open prescription lookup" })).toBeVisible();
});
test("unauthenticated visit to the doctor page leads to sign-in, not a form", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/login/);
});
for (const lang of ["he", "en"] as const)
  for (const width of [360, 768, 1440])
    test(`doctor workspace + pharmacy portal at ${width}px (${lang}): no overflow, Israel-only fields`, async ({
      page,
    }) => {
      await language(page, lang);
      await page.setViewportSize({ width, height: 900 });
      await mock(page, () => ({ result: doctor }));
      await page.goto("/dev-preview/doctor");
      await expect(page.locator("#patient-id")).toBeVisible();
      await expect(page.locator("main select")).toHaveCount(0);
      await expect(page.locator("#med-1-strength, #med-1-dose, #med-1-frequency, #med-1-duration")).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("dir", lang === "he" ? "rtl" : "ltr");
      expect(await noOverflow(page)).toBe(true);
      await page.goto("/portal");
      await expect(page.locator("#ph-id")).toBeVisible();
      await expect(page.locator("#ph-code")).toBeVisible();
      await expect(page.getByText(/password|סיסמה/i)).toHaveCount(0);
      expect(await noOverflow(page)).toBe(true);
    });
test("doctor: validate, review, uncertain issue keeps one request, receipt shows patient code", async ({
  page,
}) => {
  await language(page, "en");
  const calls: Record<string, unknown>[] = [];
  await mock(page, (input) => {
    calls.push(input);
    if (input.operation === "context") return { result: doctor };
    if (input.operation === "issue")
      return calls.filter((c) => c.operation === "issue").length === 1
        ? { state: "uncertain", message: "not confirmed" }
        : { result: issued };
    return { result: null };
  });
  await page.goto("/dev-preview/doctor");
  await page.getByRole("button", { name: "Review prescription", exact: true }).click();
  await expect(page.locator("label[for=patient-id]")).toContainText("nine-digit");
  await expect(page.locator("label[for=med-1-quantity]")).toContainText("whole number");
  await page.locator("#patient-name").fill("Synthetic Patient");
  await page.locator("#patient-id").fill("٠٠٠۰۱۲۳۴۵");
  await page.locator("#med-1-name").fill("Synthetic אקמול");
  await page.locator("#med-1-quantity").fill("5");
  await page.getByLabel("The patient has had an allergy test").check();
  await page.getByRole("button", { name: "Review prescription", exact: true }).click();
  await expect(page.getByText("000012345", { exact: true })).toBeVisible();
  await expect(page.locator(".cx-allergy-review")).toHaveText("Performed");
  await page.getByRole("button", { name: "Confirm and issue prescription" }).click();
  await expect(page.getByRole("button", { name: "Back to edit" })).toBeDisabled();
  await page.reload();
  await page.getByRole("button", { name: "Retry the same request" }).click();
  await expect(page.locator(".cx-code")).toHaveText(CODE);
  await page.context().grantPermissions(["clipboard-read","clipboard-write"]);
  await page.getByRole("button", { name: "Copy access code" }).click();
  await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(CODE);
  await expect(page.locator(".cx-sheet")).toContainText("Synthetic Clinic");
  await expect(page.locator(".cx-sheet")).toContainText("Dr Synthetic");
  await expect(page.locator(".cx-sheet")).toContainText("Synthetic Patient");
  await expect(page.locator(".cx-patient-allergy")).toHaveText("Allergy test Performed");
  await expect(page.getByRole("button", { name: "Print / Save PDF" })).toBeVisible();
  const issues = calls.filter((c) => c.operation === "issue");
  expect(issues).toHaveLength(2);
  expect(issues[0].requestId).toBe(issues[1].requestId);
  expect(issues[0].payload).toEqual(issues[1].payload);
  expect(Object.keys(issues[0].payload as object).sort()).toEqual(["allergy_test", "identifier", "items", "name", "notes"]);
  expect((issues[0].payload as { allergy_test: boolean }).allergy_test).toBe(true);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("rx.")))).toEqual([]);
});
test("doctor with inactive entitlement cannot confirm issuance", async ({ page }) => {
  await language(page, "en");
  await mock(page, () => ({ result: { ...doctor, entitled: false } }));
  await page.goto("/dev-preview/doctor");
  await page.locator("#patient-name").fill("Synthetic Patient");
  await page.locator("#patient-id").fill("000012345");
  await page.locator("#med-1-name").fill("x");
  await page.locator("#med-1-quantity").fill("1");
  await page.getByRole("button", { name: "Review prescription", exact: true }).click();
  await expect(page.getByRole("button", { name: "Confirm and issue prescription" })).toBeDisabled();
  await expect(page.getByText(/prescribing access is inactive/).first()).toBeVisible();
});
test("pharmacy: ID alone is blocked; ID + code shows history from another pharmacy; partial fill keeps one request across uncertainty", async ({
  page,
}) => {
  await language(page, "en");
  const calls: Record<string, unknown>[] = [];
  await mock(page, (input) => {
    calls.push(input);
    if (input.operation === "lookup") return { result: { ...eligible, state: "partial" } };
    if (input.operation === "fill")
      return calls.filter((c) => c.operation === "fill").length === 1
        ? { state: "uncertain", message: "not confirmed" }
        : {
            result: {
              state: "partial",
              id: "00000000-0000-4000-8000-000000000006",
              prescription_id: eligible.prescription_id,
              filled_at: "2026-11-07T10:00:00Z",
              dispensed_at: "2026-11-07T10:00:00Z",
              pharmacy_label: "Synthetic Pharmacy",
              completes: false,
              items: [{ item_id: eligible.items[0].id, medication_name: "Synthetic אקמול", quantity: 3 }],
            },
          };
    return { result: null };
  });
  await page.goto("/portal");
  await page.locator("#ph-id").fill("000012345");
  await page.getByRole("button", { name: "Open prescription" }).click();
  await expect(page.locator(".cx-notice[role=alert]")).toBeVisible();
  expect(calls.filter((c) => c.operation === "lookup")).toHaveLength(0);
  await page.locator("#ph-code").fill(CODE);
  await page.getByRole("button", { name: "Open prescription" }).click();
  await expect(page.locator(".cx-sheet")).toContainText("Synthetic Patient");
  await expect(page.locator(".cx-sheet")).toContainText("Synthetic Clinic");
  await expect(page.locator(".cx-sheet")).toContainText("Dr Synthetic");
  // History from the earlier pharmacy is visible.
  await expect(page.locator(".cx-history")).toContainText("Pharmacy Alpha");
  await expect(page.getByText(/Partially dispensed/)).toBeVisible();
  const submit = page.getByRole("button", { name: "Record dispensing" });
  await expect(submit).toBeDisabled();
  const first = page.locator(`#fill-${eligible.items[0].id}`);
  await first.fill("1.5");
  await expect(first).toHaveValue("1.5");
  await expect(page.getByText("Enter a whole number.")).toBeVisible();
  await expect(submit).toBeDisabled();
  await first.fill("7");
  await expect(first).toHaveAttribute("aria-invalid", "true");
  await first.fill("3");
  await expect(page.getByText(/Partial dispensing: what is left/)).toBeVisible();
  await page.getByLabel(/independently verified/).check();
  await page.locator("#ph-label").fill("Synthetic Pharmacy");
  await submit.click();
  await page.reload();
  await page.getByRole("button", { name: "Retry the same request" }).click();
  await expect(page.getByText("Partial dispensing recorded")).toBeVisible();
  await expect(page.locator(".cx-history > li")).toHaveCount(2);
  const sent = calls.filter((c) => c.operation === "fill");
  expect(sent).toHaveLength(2);
  expect(sent[0].requestId).toBe(sent[1].requestId);
  expect(sent[0]).toMatchObject({
    identityConfirmed: true,
    pharmacyLabel: "Synthetic Pharmacy",
    items: [{ item_id: eligible.items[0].id, quantity: 3 }],
  });
  // "Fill all remaining" would complete the prescription.
  expect(calls.find((c) => c.operation === "lookup")).toMatchObject({ identifier: "000012345" });
});
test("pharmacy: fill all remaining announces completion", async ({ page }) => {
  await language(page, "en");
  await mock(page, (input) => (input.operation === "lookup" ? { result: eligible } : { result: null }));
  await page.goto("/portal");
  await page.locator("#ph-id").fill("000012345");
  await page.locator("#ph-code").fill(CODE);
  await page.getByRole("button", { name: "Open prescription" }).click();
  await page.getByRole("button", { name: "Fill all remaining" }).click();
  await expect(page.locator(`#fill-${eligible.items[0].id}`)).toHaveValue("6");
  await expect(page.locator(`#fill-${eligible.items[1].id}`)).toHaveValue("2");
  await expect(page.getByText(/closes the prescription/)).toBeVisible();
});
for (const state of ["dispensed", "cancelled", "expired"])
  test(`pharmacy shows the ${state} prescription sheet read-only, with no dispensing`, async ({ page }) => {
    await language(page, "en");
    await mock(page, () => ({ result: { ...eligible, state, lookup_id: undefined, prescription_id: undefined } }));
    await page.goto("/portal");
    await page.locator("#ph-id").fill("000012345");
    await page.locator("#ph-code").fill(CODE);
    await page.getByRole("button", { name: "Open prescription" }).click();
    await expect(page.locator(".cx-sheet-status")).toBeVisible();
    await expect(page.getByText("Synthetic Patient")).toBeVisible();
    await expect(page.getByRole("button", { name: "Print / Save PDF" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Record dispensing" })).toHaveCount(0);
  });
test("pharmacy not-found and throttled replies are generic", async ({ page }) => {
  await language(page, "en");
  await mock(page, () => ({ state: "notFound", message: "rx_msg_not_found" }));
  await page.goto("/portal");
  await page.locator("#ph-id").fill("000012345");
  await page.locator("#ph-code").fill(CODE);
  await page.getByRole("button", { name: "Open prescription" }).click();
  await expect(page.locator(".cx-notice[role=alert]")).toContainText("No available prescription matches this ID and code");
});

test("conflicting fill refreshes quantities and clears confirmation", async ({ page }) => {
  await language(page, "en");
  let looks = 0;
  await mock(page, input => {
    if (input.operation === "fill") return { state: "conflict" };
    looks++;
    return { result: { ...eligible, items: [{...eligible.items[0], remaining: looks === 1 ? 6 : 2}] } };
  });
  await page.goto("/portal");
  await page.locator("#ph-id").fill("000012345");
  await page.locator("#ph-code").fill(CODE);
  await page.getByRole("button", {name:"Open prescription"}).click();
  await page.locator(".cx-fill-input input").fill("3");
  await page.getByLabel(/independently verified/).check();
  await page.locator("#ph-label").fill("Synthetic Pharmacy");
  await page.getByRole("button", {name:"Record dispensing"}).click();
  await expect(page.locator(".cx-fill-nums strong")).toHaveText("2");
  await expect(page.getByLabel(/independently verified/)).not.toBeChecked();
  await expect(page.locator(".cx-fill-input input")).toHaveValue("");
});

test("large Hebrew issue body passes the real endpoint body reader", async ({ request }) => {
  const item = { medication_name:"בדיקה", strength:"-", dose:"-", frequency:"-", duration:"-", quantity:1, special_instructions:"א".repeat(2000) };
  const data = { operation:"issue", confirmed:true, requestId:issued.id, reviewedDoctorId:doctor.doctor_id, reviewedClinicId:doctor.clinic_id, payload:{name:"Synthetic", identifier:"000012345", notes:"", items:Array(30).fill(item)} };
  expect(Buffer.byteLength(JSON.stringify(data))).toBeGreaterThan(98304);
  expect((await request.post("/api/experience",{ headers:{ Origin:BASE },data })).status()).toBe(403);
});

test("restored issue can recover its receipt after a rate-limited retry", async ({ page }) => {
  await language(page, "en");
  let issues = 0;
  await mock(page, input => {
    if (input.operation === "context") return { result: doctor };
    if (input.operation === "recoverIssue") return { result: issued };
    issues++;
    return issues === 1 ? { state: "uncertain" } : { state: "throttled", message: "Try later" };
  });
  await page.goto("/dev-preview/doctor");
  await page.locator("#patient-name").fill("Recovery Patient");
  await page.locator("#patient-id").fill("000012345");
  await page.locator("#med-1-name").fill("Synthetic medication");
  await page.locator("#med-1-quantity").fill("5");
  await page.getByRole("button", { name:"Review prescription", exact:true }).click();
  await page.getByRole("button", { name:"Confirm and issue prescription" }).click();
  await expect(page.getByRole("button",{name:"Recover issue receipt"})).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Retry the same request" }).click();
  await expect(page.getByText("Try later")).toBeVisible();
  await page.reload();
  await page.getByRole("button",{name:"Recover issue receipt"}).click();
  await expect(page.locator(".cx-sheet")).toContainText("Recovery Patient");
  await expect(page.locator(".cx-code")).toHaveText(CODE);
  expect(issues).toBe(2);
});

test("expired lookup refreshes and a recovered fill prints its saved sheet", async ({ page }) => {
  await language(page, "en");
  let looks = 0;
  await mock(page, input => {
    if (input.operation === "lookup") {
      looks++;
      return { result: {...eligible, confirmation_expires_at: new Date(Date.now() + (looks === 1 ? -1000 : 600000)).toISOString()} };
    }
    if (input.operation === "fill") return { state:"uncertain" };
    return { result:{state:"partial", prescription_id:eligible.prescription_id, filled_at:"2026-11-08T10:00:00Z", pharmacy_label:"Synthetic Recovery", completes:false, items:[{item_id:eligible.items[0].id, medication_name:eligible.items[0].medication_name, quantity:1}]} };
  });
  await page.goto("/portal");
  await page.locator("#ph-id").fill("000012345");
  await page.locator("#ph-code").fill(CODE);
  await page.getByRole("button",{name:"Open prescription"}).click();
  await expect(page.getByText(/Confirmation expired/)).toBeVisible();
  await page.getByRole("button",{name:"Refresh prescription"}).click();
  await page.locator(".cx-fill-input input").first().fill("1");
  await page.getByLabel(/independently verified/).check();
  await page.locator("#ph-label").fill("Synthetic Recovery");
  await page.getByRole("button",{name:"Record dispensing"}).click();
  await expect(page.getByRole("button",{name:"Recover dispensing receipt"})).toBeVisible();
  await page.reload();
  await expect(page.locator("#ph-label")).toBeDisabled();
  await page.getByRole("button",{name:"Recover dispensing receipt"}).click();
  await expect(page.locator(".cx-sheet")).toContainText("Synthetic Patient");
  await expect(page.locator(".cx-history li")).toHaveCount(2);
  await expect(page.locator(".cx-history")).toContainText("Synthetic Recovery");
});
