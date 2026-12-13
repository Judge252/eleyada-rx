import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { createServerClient } from "@supabase/ssr";
import { startTestDatabase } from "./local-postgres.mjs";
import { localPostgrest } from "./postgrest-server.mjs";
import { localAdminAuth } from "./admin-auth-fixture.mjs";

test("admin, doctor, and pharmacy workflows on local Next.js and PostgreSQL", { timeout: 180000 }, async () => {
  const db = await startTestDatabase();
  let rest, auth, browser, next;
  try {
    const q = (sql, args) => db.owner.query(sql,args);
    const restPassword = randomBytes(32).toString("hex");
    await q("create role local_admin_rest login noinherit password '" + restPassword + "'; grant authenticated,anon to local_admin_rest");
    rest = await localPostgrest(db,{user:"local_admin_rest",password:restPassword});
    auth = await localAdminAuth(db,rest);
    const secret = randomBytes(32).toString("hex");
    const suffix = "@prescribers.clinic-rx.invalid";
    const clinic = randomUUID();
    const pharmacy = randomUUID();
    const originalPassword = "Synthetic!" + randomBytes(10).toString("hex");
    const first = await auth.add("admin-one"+suffix,originalPassword);
    const second = await auth.add("admin-two"+suffix,originalPassword);
    const pharmacist = await auth.add("pharm-test"+suffix,originalPassword);
    await q("insert into rx_private.admin_accounts(user_id,display_name) values($1,'First Admin'),($2,'Second Admin')",[first.id,second.id]);
    await q("insert into public.clinics(id,name) values($1,'Synthetic Clinic')",[clinic]);
    await q("insert into public.pharmacies(id,name) values($1,'Synthetic Signed Pharmacy')",[pharmacy]);
    await q("insert into public.app_users(id,role,pharmacy_id) values($1,'pharmacist',$2)",[pharmacist.id,pharmacy]);
    await q("select vault.create_secret($1,'al_eyada_rx.lookup.v1')",[secret]);

    const socket = createServer();
    await new Promise(resolve => socket.listen(0,"127.0.0.1",resolve));
    const port = socket.address().port;
    await new Promise(resolve => socket.close(resolve));
    const base = "http://127.0.0.1:"+port;
    next = spawn(process.execPath, ["node_modules/next/dist/bin/next","dev","-H","127.0.0.1","-p",String(port)],{
      stdio:process.env.RX_TEST_DEBUG ? "inherit" : "ignore",windowsHide:true,env:{...process.env,
        NEXT_PUBLIC_SUPABASE_URL:auth.base,NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:auth.publishable,
        RX_SUPABASE_AUTH_SECRET:auth.secret,RX_LOGIN_EMAIL_DOMAIN:suffix.slice(1)},
    });
    for (let i=0;;i++) {
      if (await fetch(base+"/portal").then(r => r.ok,() => false)) break;
      assert.ok(i<120 && next.exitCode===null,"Local Next.js did not start");
      await delay(250);
    }
    browser = await chromium.launch();
    const newPage = async () => {
      const context = await browser.newContext();
      await context.addCookies([{ name:"clinic_rx_language",value:"en",url:base }]);
      return context.newPage();
    };
    const login = async (page,username,password) => {
      await page.goto(base+"/login");
      await page.locator("#username").fill(username);
      await page.locator("#password").fill(password);
      await page.locator("form button[type=submit]").click();
    };
    const one = await newPage(), two = await newPage(), doctor = await newPage(), publicPage = await newPage();
    await publicPage.goto(base+"/admin/prescriptions");
    await expect(publicPage).toHaveURL(/\/login\?reason=access/);
    await Promise.all([login(one,"admin-one",originalPassword),login(two,"admin-two",originalPassword)]);
    await expect(one.getByText("First Admin",{exact:true})).toBeVisible();
    await expect(two.getByText("Second Admin",{exact:true})).toBeVisible();

    await one.locator(".rx-admin-create summary").click();
    const create = one.locator(".rx-admin-create form");
    await create.getByLabel("Username").fill("admin-one");
    await create.getByLabel("Hebrew display name").fill("רופא בדיקה");
    await create.getByLabel("English display name").fill("Synthetic Doctor");
    await create.getByLabel("Medical license number").fill("1204990");
    await create.getByLabel("Clinic").fill("Synthetic Clinic");
    const sessionUrl = "**/api/auth/session";
    const username = create.getByLabel("Username");
    await username.focus();
    for (const restore of [false, true]) {
      const intercepted = Promise.withResolvers();
      await one.route(sessionUrl, route => intercepted.resolve(route), { times: 1 });
      await one.evaluate(restoring => {
        if (restoring) {
          window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
          window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        } else {
          window.dispatchEvent(new Event("focus"));
        }
      }, restore);
      const route = await intercepted.promise;
      assert.equal(await username.isVisible(), !restore);
      if (!restore) await expect(username).toBeFocused();
      await Promise.all([one.waitForResponse(sessionUrl), route.continue()]);
      await expect(username).toBeVisible();
      await expect(username).toHaveValue("admin-one");
    }
    await create.getByRole("button",{name:"Add doctor"}).click();
    await expect(create.getByText(/username is already in use/)).toBeVisible();
    await expect(create.getByLabel("Clinic")).toHaveValue("Synthetic Clinic");
    await create.getByLabel("Username").fill("doctor-local");
    await create.getByRole("button",{name:"Add doctor"}).click();
    await expect(create.locator("output")).toBeVisible();
    const temporary = await create.locator("output").textContent();
    await create.getByRole("button",{name:"Hide password"}).click();
    await expect(create.locator("output")).toHaveCount(0);
    const providerCall = (operation, token, body = {}) => fetch(auth.base + "/rest/v1/rpc/" + operation, {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await providerCall("rx_admin_doctors", "")).status, 401);

    await login(doctor,"doctor-local",temporary);
    await expect(doctor).toHaveURL(/\/change-password$/);
    const post = (page, data) => page.request.post(base+"/api/experience",{ headers:{Origin:base},data });
    assert.equal((await post(doctor,{operation:"context"})).status(),403);
    const newPassword = "Changed!" + randomBytes(10).toString("hex");
    await doctor.getByLabel("Temporary password",{exact:true}).fill(temporary);
    await doctor.getByLabel("New password",{exact:true}).fill(newPassword);
    await doctor.getByLabel("Confirm new password").fill(newPassword);
    await doctor.getByRole("button",{name:"Change temporary password"}).click();
    await expect(doctor).toHaveURL(/\/login\?changed=1/);
    await login(doctor,"doctor-local",newPassword);
    await expect(doctor.locator(".cx-aside")).toContainText("1204990");
    await expect(doctor.locator(".cx-aside .cx-state-pill")).toHaveText("Active");
    // Even a legacy inactive subscription must not block an enrolled doctor.
    await q("insert into public.clinic_entitlements(clinic_id,is_active) values($1,false)",[clinic]);
    const doctorRow = (await q("select id from auth.users where email=$1", ["doctor-local"+suffix])).rows[0];
    const doctorSession = await auth.startSession(doctorRow);
    assert.equal((await providerCall("rx_admin_doctors", doctorSession.access_token)).status, 403);
    await doctor.goto(base+"/admin/activity");
    await expect(doctor).toHaveURL(base+"/");
    await expect(doctor.locator(".cx-aside .cx-state-pill")).toHaveText("Active");
    await doctor.locator("#patient-name").fill("Synthetic Patient");
    await doctor.locator("#patient-id").fill("000012345");
    await doctor.locator("#med-1-name").fill("Synthetic medication");
    await doctor.locator("#med-1-quantity").fill("10");
    await doctor.getByRole("button",{name:"Review prescription",exact:true}).click();
    await expect(doctor.locator(".cx-dl")).toContainText("1204990");
    await doctor.getByRole("button",{name:"Confirm and issue prescription"}).click();
    const codeElement = doctor.locator(".cx-code");
    await expect(codeElement).toBeVisible();
    const code = await codeElement.textContent();
    await expect(doctor.locator(".cx-sheet")).toContainText("1204990");

    await publicPage.goto(base+"/portal");
    await publicPage.locator("#ph-id").fill("000012345");
    await publicPage.locator("#ph-code").fill(code.trim());
    await publicPage.getByRole("button",{name:"Open prescription"}).click();
    await expect(publicPage.locator(".cx-sheet")).toContainText("1204990");
    await publicPage.locator(".cx-fill-input input").fill("4");
    await publicPage.getByLabel(/independently verified/).check();
    await publicPage.locator("#ph-label").fill("Synthetic Pharmacy");
    await publicPage.getByRole("button",{name:"Record dispensing"}).click();
    await expect(publicPage.getByText("Partial dispensing recorded")).toBeVisible();

    await two.getByRole("link",{name:"Prescriptions",exact:true}).click();
    await two.getByLabel("Exact patient ID").fill("000012345");
    await two.getByLabel("Prescription reference").fill(code.trim());
    await two.getByRole("button",{name:"Search prescriptions"}).click();
    const result = two.locator(".rx-admin-result");
    await expect(result).toContainText("•••••••45");
    await expect(result).toContainText("Partially dispensed");
    await expect(result).not.toContainText("000012345");
    await two.locator("select[name=doctor]").selectOption(doctorRow.id);
    await two.locator("select[name=clinic]").selectOption(clinic);
    await two.locator("select[name=status]").selectOption("partial");
    const today = new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Jerusalem"}).format(new Date());
    await two.getByLabel("From date").fill(today);
    await two.getByLabel("Through date").fill(today);
    await two.getByRole("button",{name:"Search prescriptions"}).click();
    await expect(result).toHaveCount(1);
    await result.click();
    await expect(two.locator(".cx-sheet")).toContainText("Synthetic Patient");
    await expect(two.locator(".cx-history")).toContainText("Self-reported");
    await expect(two.locator(".cx-history")).toContainText("× 4");

    await one.goto(base+"/admin/doctors");
    await one.locator(".rx-admin-row summary").click();
    await one.getByLabel("Medical license number",{exact:true}).last().fill("1234567");
    await one.getByRole("button",{name:"Save profile"}).click();
    await expect(one.locator(".rx-admin-row summary")).toContainText("1234567");
    await two.reload();
    await expect(two.locator(".cx-sheet")).toContainText("1204990");
    await expect(two.locator(".cx-sheet")).not.toContainText("1234567");

    await mkdir(".local/admin-qa",{recursive:true});
    await two.screenshot({path:".local/admin-qa/prescription.png",fullPage:true});
    await two.emulateMedia({media:"print"});
    await expect(two.locator(".cx-party").first()).toContainText("Medical license number");
    await two.pdf({path:".local/admin-qa/license.pdf",preferCSSPageSize:true});
    await two.emulateMedia({media:"screen"});

    await one.getByRole("button",{name:"Deactivate",exact:true}).click();
    await expect(one.locator(".rx-admin-row summary")).toContainText("Inactive");
    const blocked = await providerCall("issue_form_prescription",doctorSession.access_token,{p_request_id:randomUUID(),p_payload:{},p_confirmed:true});
    assert.equal(blocked.status,403);
    assert.equal((await post(doctor,{operation:"context"})).status(),403);
    await one.getByRole("button",{name:"Reactivate",exact:true}).click();
    await expect(one.locator(".rx-admin-row summary")).toContainText("Active");
    assert.equal((await post(doctor,{operation:"context"})).status(),403);
    one.once("dialog",dialog=>dialog.accept());
    await one.getByRole("button",{name:"Reset password",exact:true}).click();
    await expect(one.locator(".rx-admin-row output")).toBeVisible();
    const reset = await one.locator(".rx-admin-row output").textContent();
    await login(doctor,"doctor-local",reset);
    await expect(doctor).toHaveURL(/\/change-password$/);

    const pharmacyPage = await newPage();
    const cookies = [];
    const scoped = createServerClient(auth.base,auth.publishable,{ cookies:{getAll:()=>[],setAll:values=>cookies.push(...values)} });
    assert.equal((await scoped.auth.signInWithPassword({email:pharmacist.email,password:originalPassword})).error,null);
    await pharmacyPage.context().addCookies(cookies.map(({name,value})=>({name,value,url:base})));
    const pharmacySession = await auth.startSession(pharmacist);
    assert.equal((await providerCall("rx_admin_doctors",pharmacySession.access_token)).status,403);
    await pharmacyPage.goto(base+"/admin/doctors");
    await expect(pharmacyPage).toHaveURL(base+"/portal");

    await two.goto(base+"/admin/activity");
    for (const event of ["Doctor added","Temporary password changed","Doctor profile edited","Doctor deactivated",
      "Doctor reactivated","Temporary password issued","Prescription issued","Partial fill recorded",
      "Sensitive prescription search","Prescription details viewed","Reference retrieved"])
      await expect(two.getByText(event,{exact:true}).first()).toBeVisible();
    const audit = (await q("select jsonb_agg(to_jsonb(e)) as events from rx_private.admin_events e")).rows[0].events;
    const encoded = JSON.stringify(audit);
    for (const protectedValue of [temporary,newPassword,reset,"000012345"]) assert.ok(!encoded.includes(protectedValue));
    assert.ok(audit.some(event=>event.actor_id===first.id && event.event==="doctor.onboarded"));
    assert.ok(audit.some(event=>event.actor_id===second.id && event.event==="prescription.details_viewed"));
    await assert.rejects(q("delete from rx_private.admin_events"),{code:"23514"});

    await two.setViewportSize({width:390,height:844});
    await two.context().addCookies([{name:"clinic_rx_language",value:"he",url:base}]);
    await two.reload();
    await expect(two.locator("html")).toHaveAttribute("dir","rtl");
    assert.ok(await two.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
    await two.screenshot({path:".local/admin-qa/activity-mobile.png",fullPage:true});
  } finally {
    await browser?.close();
    if (next?.exitCode === null) {
      const exit = new Promise(resolve=>next.once("exit",resolve));
      next.kill();
      await exit;
    }
    await auth?.stop();
    await rest?.stop();
    await db.stop();
  }
});
