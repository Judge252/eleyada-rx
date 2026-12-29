import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { startTestDatabase } from "./local-postgres.mjs";

async function script(name, variables) {
  const sql = await readFile("scripts/admin/" + name,"utf8");
  return sql.split("\n").slice(1).join("\n").replace(/:'(\w+)'/g, (_match, key) => {
    assert.ok(Object.hasOwn(variables,key));
    return "'" + variables[key].replaceAll("'","''") + "'";
  });
}

test("operator scripts atomically bootstrap both admins and guard a single license update", async () => {
  const db = await startTestDatabase();
  try {
    const first_id = randomUUID(), second_id = randomUUID(), doctor_id = randomUUID(), clinic_id = randomUUID();
    const login_domain = "prescribers.clinic-rx.invalid";
    const first_email = "admin-first@" + login_domain, second_email = "admin-second@" + login_domain;
    const username = "synthetic-doctor";
    const q = (sql,args) => db.owner.query(sql,args);
    await q("insert into auth.users(id,email,email_confirmed_at) values($1,$2,now()),($3,$4,now()),($5,$6,now())",
      [first_id,first_email,second_id,second_email,doctor_id,username+"@"+login_domain]);
    const seed = {first_id,first_email,first_name:"First Operator",second_id,second_email,second_name:"Second Operator"};
    await assert.rejects(q(await script("bootstrap.sql",{...seed,second_email:"incorrect@example.invalid"})),/does not match/);
    await q("rollback");
    assert.equal((await q("select * from rx_private.admin_accounts")).rowCount,0);
    await q(await script("bootstrap.sql",seed));
    await q(await script("bootstrap.sql",seed));
    assert.equal((await q("select * from rx_private.admin_accounts")).rowCount,2);

    await q("insert into public.app_users(id,role) values($1,'doctor')",[doctor_id]);
    await q("insert into public.prescribers(user_id,display_name,approved) values($1,'Synthetic Doctor',true)",[doctor_id]);
    await q("insert into public.clinics(id,name) values($1,'Synthetic Clinic')",[clinic_id]);
    await q("insert into public.clinic_memberships(user_id,clinic_id) values($1,$2)",[doctor_id,clinic_id]);
    const verified = { doctor_id, username, login_domain, clinic_id, admin_id:first_id };
    await assert.rejects(q(await script("set-amin-license.sql",{...verified, clinic_id:randomUUID()})),/must match/);
    await q("rollback");
    assert.equal((await q("select medical_license_number from public.prescribers where user_id=$1",[doctor_id])).rows[0].medical_license_number,null);
    await q(await script("set-amin-license.sql",verified));
    await q(await script("set-amin-license.sql",verified));
    assert.equal((await q("select medical_license_number from public.prescribers where user_id=$1",[doctor_id])).rows[0].medical_license_number,"1204990");
    assert.equal((await q("select * from rx_private.admin_events where subject_id=$1",[doctor_id])).rowCount,1);

    const orphan = randomUUID(), secondClinic = randomUUID(), session = randomUUID();
    const email = "test-onboarding@" + login_domain;
    const version = randomUUID();
    await q("insert into auth.users(id,email,email_confirmed_at,raw_app_meta_data) values($1,$2,now(),$3)",
      [orphan,email,{rx_onboarding:true,rx_password_pending:false,rx_password_version:version}]);
    await q("insert into auth.sessions(id,user_id) values($1,$2)",[session,first_id]);
    await q("insert into public.clinics(id,name) values($1,'Second Synthetic Clinic')",[secondClinic]);
    async function asAdmin(sql,args) {
      await q("begin");
      try {
        await q("set local role authenticated");
        await q("select set_config('request.jwt.claims',$1,true)",
          [JSON.stringify({sub:first_id,session_id:session,role:"authenticated"})]);
        const result = await q(sql,args);
        await q("commit");
        return result;
      } catch (error) {
        await q("rollback");
        throw error;
      }
    }
    const save = "select public.rx_admin_save_doctor($1,$2,$3,$4,$5,$6,$7,$8)";
    const onboarding = [orphan,clinic_id,"רופא לדוגמה","Synthetic New Doctor","0001234",true,email,version];
    await assert.rejects(asAdmin(save,[orphan,randomUUID(),...onboarding.slice(2)]),{code:"22023"});
    assert.equal((await q("select id from public.app_users where id=$1",[orphan])).rowCount,0);
    await asAdmin(save,onboarding);
    await assert.rejects(asAdmin(save,onboarding),{code:"23505"});
    await asAdmin(save,[orphan,secondClinic,"רופא לדוגמה","Synthetic New Doctor","0001234",false,null,null]);
    assert.equal((await q("select clinic_id from public.clinic_memberships where user_id=$1",[orphan])).rows[0].clinic_id,secondClinic);
    assert.equal((await q("select medical_license_number from public.prescribers where user_id=$1",[orphan])).rows[0].medical_license_number,"0001234");
    const saveByName = "select public.rx_admin_save_doctor_with_clinic_name($1,$2,$3,$4,$5,$6)";
    const move = name => [orphan,name,"רופא לדוגמה","Synthetic New Doctor","0001234",false];
    await asAdmin(saveByName,move("  Second   Synthetic clinic "));
    assert.equal((await q("select clinic_id from public.clinic_memberships where user_id=$1",[orphan])).rows[0].clinic_id,secondClinic);

    await assert.rejects(asAdmin(saveByName,[randomUUID(),...move("Never Saved Clinic").slice(1)]),{code:"PT404"});
    assert.equal((await q("select id from public.clinics where name='Never Saved Clinic'")).rowCount,0);
    await asAdmin(saveByName,move("מרפאה חדשה"));
    await asAdmin(saveByName,move("מרפאה   חדשה"));
    const assigned = await q("select c.name from public.clinics c join public.clinic_memberships m on m.clinic_id=c.id where m.user_id=$1",[orphan]);
    assert.equal(assigned.rows[0].name,"מרפאה חדשה");
    assert.equal((await q("select id from public.clinics where name='מרפאה חדשה'")).rowCount,1);

    // Password reset as Supabase Auth performs it (hash, then metadata, one transaction): never leaves a forced change.
    async function reset(pending, previous, next) {
      await q("begin");
      try {
        await q("update auth.users set encrypted_password=$2 where id=$1",[orphan,"hash-"+next]);
        await q("update auth.users set raw_app_meta_data=raw_app_meta_data||$2::jsonb where id=$1",[orphan,{
          rx_password_action:"reset",rx_previous_password_version:previous,rx_password_version:next,
          rx_password_pending:pending,rx_password_actor:first_id }]);
        await q("commit");
      } catch (error) {
        await q("rollback");
        throw error;
      }
    }
    const next = randomUUID();
    await assert.rejects(reset(true,version,randomUUID()),{code:"42501"});
    await reset(false,version,next);
    const stored = (await q("select raw_app_meta_data as m from auth.users where id=$1",[orphan])).rows[0].m;
    assert.equal(stored.rx_password_pending,false);
    assert.equal(stored.rx_password_version,next);
    assert.equal(stored.rx_password_action,undefined);
  } finally {
    await db.stop();
  }
});
