begin;

create table rx_private.admin_accounts (
  user_id uuid primary key references auth.users(id),
  display_name text not null check (length(btrim(display_name)) between 1 and 160),
  is_active boolean not null default true
);
create table rx_private.admin_events (
  id uuid primary key default gen_random_uuid(),
  occurred_at timestamptz not null default clock_timestamp(),
  actor_id uuid not null,
  event text not null,
  subject_id uuid,
  changes jsonb not null default '{}'::jsonb
);
alter table rx_private.admin_accounts enable row level security;
alter table rx_private.admin_events enable row level security;
revoke all on rx_private.admin_accounts, rx_private.admin_events from public, anon, authenticated, service_role;
create trigger immutable_admin_events before update or delete on rx_private.admin_events
for each row execute function rx_private.guard_audit_history();

alter table public.app_users add column clinical_sessions_after timestamptz;
alter table public.prescribers add column medical_license_number text
  check (medical_license_number is null or medical_license_number ~ '^[0-9]{1,32}$');
alter table public.prescriptions add column medical_license_number text;

create function rx_private.capture_medical_license() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.status = 'issued' and old.status = 'draft' then
    select medical_license_number into new.medical_license_number
    from public.prescribers where user_id=new.doctor_user_id;
  elsif old.status = 'draft' then
    new.medical_license_number := null;
  end if;
  return new;
end;
$$;
revoke all on function rx_private.capture_medical_license() from public,anon,authenticated,service_role;
create trigger snapshot_medical_license before update on public.prescriptions
for each row execute function rx_private.capture_medical_license();

-- A reset invalidates earlier sessions and suspends clinical access until the password changes.
create or replace function rx_private.has_active_session() returns boolean
language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from auth.sessions s
    join auth.users a on a.id=s.user_id
    left join public.app_users u on u.id=a.id
    where s.user_id=auth.uid() and s.id::text=auth.jwt()->>'session_id'
      and (s.not_after is null or s.not_after>now())
      and (u.clinical_sessions_after is null or s.created_at>=u.clinical_sessions_after)
      and not coalesce(a.raw_app_meta_data->'rx_password_pending'='true'::jsonb,false)
  );
$$;

create function public.rx_password_change_required() returns boolean
language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from auth.sessions s join auth.users a on a.id=s.user_id
    join public.app_users u on a.id=u.id
    where s.user_id=auth.uid() and s.id::text=auth.jwt()->>'session_id'
      and (s.not_after is null or s.not_after>now()) and u.role='doctor' and u.is_active
      and (u.clinical_sessions_after is null or s.created_at>=u.clinical_sessions_after)
      and a.raw_app_meta_data->'rx_password_pending'='true'::jsonb
  );
$$;

create function public.rx_admin_identity() returns text
language sql stable security definer set search_path='' as $$
  select a.display_name from rx_private.admin_accounts a
  where a.user_id=auth.uid() and a.is_active and rx_private.has_active_session()
    and not exists (select 1 from public.app_users u where u.id=a.user_id);
$$;
create function rx_private.require_admin() returns uuid
language plpgsql stable security definer set search_path='' as $$
begin
  if public.rx_admin_identity() is null then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  return auth.uid();
end;
$$;
revoke all on function rx_private.require_admin() from public,anon,authenticated,service_role;

-- GoTrue changes the password and trusted metadata in one transaction.
-- Compare credential versions here so concurrent resets cannot both succeed.
create function rx_private.guard_admin_password_change() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  action text := new.raw_app_meta_data->>'rx_password_action';
  actor uuid;
begin
  -- GoTrue writes the password and app metadata in separate UPDATEs in the same transaction.
  if new.encrypted_password is distinct from old.encrypted_password then
    perform set_config('rx.auth_password_updated_for',old.id::text,true);
  end if;
  if action is null then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('rx-onboarding:'||old.id,0));
  if (old.raw_app_meta_data->>'rx_password_version') is distinct from
       (new.raw_app_meta_data->>'rx_previous_password_version')
     or current_setting('rx.auth_password_updated_for',true) is distinct from old.id::text
     or new.raw_app_meta_data->>'rx_password_version' is null then
    raise exception 'Credential state changed' using errcode='PT409';
  end if;
  if action in ('reset','resume') then
    actor := (new.raw_app_meta_data->>'rx_password_actor')::uuid;
    if not exists (select 1 from rx_private.admin_accounts a where a.user_id=actor and a.is_active
       and not exists (select 1 from public.app_users where id=actor))
       or new.raw_app_meta_data->'rx_password_pending' is distinct from 'true'::jsonb then
      raise exception 'Reset denied' using errcode='42501';
    end if;
  elsif action='change' and old.raw_app_meta_data->'rx_password_pending'='true'::jsonb
      and new.raw_app_meta_data->'rx_password_pending'='false'::jsonb then
    actor := old.id;
  else
    raise exception 'Password change denied' using errcode='42501';
  end if;
  if action='resume' then
    if old.raw_app_meta_data->'rx_onboarding' is distinct from 'true'::jsonb or
       exists(select 1 from public.app_users where id=old.id) then
      raise exception 'Account already mapped' using errcode='PT409';
    end if;
  else
    update public.app_users set clinical_sessions_after=clock_timestamp()
      where id=old.id and role='doctor' and (is_active or action='reset');
    if not found then raise exception 'Doctor unavailable' using errcode='42501'; end if;
  end if;
  insert into rx_private.admin_events(actor_id,event,subject_id)
  values (actor, case when action='change' then 'doctor.password_changed' else 'doctor.password_reset' end,old.id);
  perform set_config('rx.auth_password_updated_for','',true);
  new.raw_app_meta_data := new.raw_app_meta_data - array['rx_password_action','rx_previous_password_version','rx_password_actor'];
  return new;
end;
$$;
revoke all on function rx_private.guard_admin_password_change() from public,anon,authenticated,service_role;
create trigger rx_admin_password_change before update on auth.users
for each row execute function rx_private.guard_admin_password_change();

create function public.rx_admin_doctors() returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform rx_private.require_admin();
  return jsonb_build_object(
    'clinics', coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',name,'name_he',name_he,'name_en',name_en,'active',is_active) order by name) from public.clinics),'[]'),
    'doctors', coalesce((select jsonb_agg(jsonb_build_object(
      'id',u.id,'name',p.display_name,'name_he',p.display_name_he,'name_en',p.display_name_en,
      'license',p.medical_license_number,'username',split_part(a.email,'@',1),'clinic_id',m.clinic_id,
      'active',u.is_active,'pending',a.raw_app_meta_data->'rx_password_pending'='true'::jsonb) order by p.display_name)
      from public.app_users u join auth.users a on a.id=u.id join public.prescribers p on p.user_id=u.id
      left join public.clinic_memberships m on m.user_id=u.id where u.role='doctor'),'[]')
  );
end;
$$;

-- Find only an exact reserved Auth identity. An orphan from an interrupted onboarding can be adopted
-- only when it was created by this workflow and has never been assigned privileges.
create function public.rx_admin_auth_target(p_email text default null, p_id uuid default null) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform rx_private.require_admin();
  return (select jsonb_build_object('id',a.id,'mapped',u.id is not null,
      'onboarding',a.raw_app_meta_data->'rx_onboarding'='true'::jsonb)
    from auth.users a left join public.app_users u on u.id=a.id
    where ((p_id is not null and a.id=p_id and u.role='doctor')
       or (p_id is null and lower(a.email)=lower(p_email)))
    limit 1);
end;
$$;

create function public.rx_admin_save_doctor(p_id uuid,p_clinic uuid,p_he text,p_en text,p_license text,
  p_create boolean,p_email text default null,p_version text default null) returns void
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := rx_private.require_admin();
  previous public.prescribers;
  old_clinic uuid;
begin
  if coalesce(length(btrim(p_he)),0) not between 1 and 160
     or coalesce(length(btrim(p_en)),0) not between 1 and 160
     or p_license is null or p_license !~ '^[0-9]{1,32}$' then
    raise exception 'Invalid doctor profile' using errcode='22023';
  end if;
  if p_create then
    perform pg_advisory_xact_lock(hashtextextended('rx-onboarding:'||p_id,0));
    perform 1 from auth.users a where a.id=p_id and lower(a.email)=lower(p_email)
      and a.raw_app_meta_data->'rx_onboarding'='true'::jsonb
      and a.raw_app_meta_data->'rx_password_pending'='true'::jsonb
      and a.raw_app_meta_data->>'rx_password_version'=p_version
      and a.email_confirmed_at is not null;
    if not found or exists(select 1 from rx_private.admin_accounts where user_id=p_id) then
      raise exception 'Unexpected Auth identity' using errcode='42501';
    end if;
    perform 1 from public.clinics where id=p_clinic and is_active for share;
    if not found then raise exception 'Clinic unavailable' using errcode='22023'; end if;
    insert into public.app_users(id,role,clinical_sessions_after) values(p_id,'doctor',clock_timestamp());
    insert into public.prescribers(user_id,display_name,approved,display_name_he,display_name_en,medical_license_number)
      values(p_id,btrim(p_he),true,btrim(p_he),btrim(p_en),p_license);
    insert into public.clinic_memberships(user_id,clinic_id) values(p_id,p_clinic);
    insert into rx_private.admin_events(actor_id,event,subject_id,changes)
      values(actor,'doctor.onboarded',p_id,jsonb_build_object('name_he',btrim(p_he),'name_en',btrim(p_en),'clinic',p_clinic,'license',p_license));
  else
    perform 1 from public.app_users where id=p_id and role='doctor' for update;
    if not found then raise exception 'Doctor unavailable' using errcode='PT404'; end if;
    select * into strict previous from public.prescribers where user_id=p_id;
    select clinic_id into old_clinic from public.clinic_memberships where user_id=p_id;
    perform 1 from public.clinics where id=p_clinic and (is_active or id=old_clinic) for share;
    if not found then raise exception 'Clinic unavailable' using errcode='22023'; end if;
    if (previous.display_name_he,previous.display_name_en,previous.medical_license_number,old_clinic)
       is not distinct from (btrim(p_he),btrim(p_en),p_license,p_clinic) then return; end if;
    update public.prescribers set display_name=btrim(p_he),display_name_he=btrim(p_he),
      display_name_en=btrim(p_en),medical_license_number=p_license where user_id=p_id;
    insert into public.clinic_memberships(user_id,clinic_id) values(p_id,p_clinic)
      on conflict(user_id) do update set clinic_id=excluded.clinic_id;
    insert into rx_private.admin_events(actor_id,event,subject_id,changes)
      values(actor,'doctor.profile_changed',p_id,jsonb_build_object(
        'before',jsonb_build_object('name_he',previous.display_name_he,'name_en',previous.display_name_en,'license',previous.medical_license_number,'clinic',old_clinic),
        'after',jsonb_build_object('name_he',btrim(p_he),'name_en',btrim(p_en),'license',p_license,'clinic',p_clinic)));
  end if;
end;
$$;

create function public.rx_admin_doctor_status(p_id uuid,p_active boolean) returns void
language plpgsql security definer set search_path='' as $$
declare actor uuid := rx_private.require_admin();
begin
  if p_active is null then raise exception 'Status required' using errcode='22023'; end if;
  if p_active and not exists (select 1 from public.prescribers p join public.clinic_memberships m on m.user_id=p.user_id
    join public.clinics c on c.id=m.clinic_id
    where p.user_id=p_id and p.approved and c.is_active and m.is_active) then
    raise exception 'Active clinic and approved profile required' using errcode='22023';
  end if;
  update public.app_users set is_active=p_active,clinical_sessions_after=clock_timestamp()
    where id=p_id and role='doctor' and is_active is distinct from p_active;
  if found then
    insert into rx_private.admin_events(actor_id,event,subject_id)
      values(actor,case when p_active then 'doctor.reactivated' else 'doctor.deactivated' end,p_id);
  elsif not exists(select 1 from public.app_users where id=p_id and role='doctor') then
    raise exception 'Doctor unavailable' using errcode='PT404';
  end if;
end;
$$;


create function public.rx_admin_find_prescriptions(
  p_reference text default null,p_identifier text default null,p_doctor uuid default null,
  p_clinic uuid default null,p_from date default null,p_to date default null,
  p_status text default null,p_offset integer default 0
) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := rx_private.require_admin();
  ref text := upper(regexp_replace(btrim(p_reference),'[ -]','','g'));
  digest text;
  rx_id uuid;
begin
  if p_identifier is not null and p_identifier !~ '^[0-9]{9}$' then
    raise exception 'Invalid patient ID' using errcode='22023';
  end if;
  if ref is not null then
    if ref ~ '^[0-9A-F]{32}$' then rx_id := ref::uuid;
    elsif ref ~ '^RX1K1[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{32}$' then digest := rx_private.reference_digest(ref);
    elsif ref !~ '^[0-9]{6}$' or p_identifier is null then
      raise exception 'Use a valid reference, and include the patient ID for six-digit codes' using errcode='22023';
    end if;
  end if;
  if p_identifier is not null or ref is not null then
    insert into rx_private.admin_events(actor_id,event,changes)
      values(actor,'prescription.sensitive_search',jsonb_build_object('patient_id',p_identifier is not null,'reference',ref is not null));
  end if;
  return (select coalesce(jsonb_agg(to_jsonb(results) order by results.created_at desc,results.id),'[]') from (select * from (
    select p.id,p.created_at,p.issued_at,p.doctor_user_id as doctor_id,pc.clinic_id,
      case when coalesce(x.identifier,pt.patient_identifier) is not null then '•••••••'||right(coalesce(x.identifier,pt.patient_identifier),2) end as masked_id,
      case when d.id is not null then 'dispensed'
           when p.status='issued' and p.expires_at<=now() then 'expired'
           when p.status='issued' and exists(select 1 from rx_private.fills f where f.prescription_id=p.id) then 'partial'
           else p.status::text end as status
    from public.prescriptions p
    join public.patients pt on pt.id=p.patient_id
    left join rx_private.patient_clinics pc on pc.patient_id=p.patient_id
    left join rx_private.patient_identities x on x.patient_id=p.patient_id
    left join public.dispensations d on d.prescription_id=p.id
    where (p_doctor is null or p.doctor_user_id=p_doctor) and (p_clinic is null or pc.clinic_id=p_clinic)
      and (p_identifier is null or x.identifier=p_identifier or (x.patient_id is null and pt.patient_identifier=p_identifier))
      and (ref is null or p.id=rx_id or p.reference_digest=digest or
           (ref ~ '^[0-9]{6}$' and x.identifier=p_identifier and exists(
             select 1 from rx_private.short_codes s where s.prescription_id=p.id
               and s.digest=rx_private.short_digest(p.id,ref))))
      and (p_from is null or coalesce(p.issued_at,p.created_at)>=p_from::timestamp at time zone 'Asia/Jerusalem')
      and (p_to is null or coalesce(p.issued_at,p.created_at)<(p_to+1)::timestamp at time zone 'Asia/Jerusalem')
  ) filtered where p_status is null or filtered.status=p_status
    order by created_at desc,id offset greatest(coalesce(p_offset,0),0) limit 51
  ) results);
end;
$$;

create function public.rx_admin_prescription(p_id uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  actor uuid := rx_private.require_admin();
  detail jsonb;
begin
  select jsonb_build_object('id',p.id,'status',case when p.status='issued' and p.expires_at<=now() then 'expired' else p.status::text end,'created_at',p.created_at,
    'issued_at',p.issued_at,'expires_at',p.expires_at,'notes',p.doctor_notes,
    'patient_name',pt.name,'patient_id',coalesce(x.identifier,pt.patient_identifier),
    'cancellation',case when ca.prescription_id is not null then
      jsonb_build_object('at',ca.cancelled_at,'reason',ca.reason,'actor',ca.actor_user_id) end)
    || rx_private.public_sheet(p.id) || rx_private.public_fill_state(p.id)
  into detail from public.prescriptions p join public.patients pt on pt.id=p.patient_id
  left join rx_private.patient_identities x on x.patient_id=p.patient_id
  left join rx_private.cancellation_receipts ca on ca.prescription_id=p.id
  where p.id=p_id;
  if detail is not null then
    insert into rx_private.admin_events(actor_id,event,subject_id)
    values(actor,'prescription.details_viewed',p_id);
  end if;
  return detail;
end;
$$;

create function public.rx_admin_activity(p_offset integer default 0) returns jsonb
language plpgsql security definer set search_path='' as $$
begin
  perform rx_private.require_admin();
  return (select coalesce(jsonb_agg(to_jsonb(t) || jsonb_build_object(
    'actor_name',coalesce(a.display_name,p.display_name)) order by t.at desc,t.id),'[]')
  from (
    select * from (
      select id,occurred_at as at,actor_id,event,subject_id,changes from rx_private.admin_events
      union all
      select e.id,e.occurred_at,e.actor_user_id,
        case when metadata->>'new_status'='issued' and metadata->>'old_status'='draft' then 'prescription.issued'
             when metadata->>'new_status'='cancelled' then 'prescription.cancelled'
             when event_type='prescriptions.update' and metadata->>'new_status'='draft' then 'prescription.draft_edited'
             when event_type='dispensations.insert' then 'prescription.dispensed'
             else event_type end,
        case when e.event_type='dispensations.insert' then d.prescription_id else e.entity_id end,
        e.metadata || case when d.id is not null then jsonb_build_object('pharmacy',coalesce(ph.name,d.pharmacy_label),'self_reported',d.access_method='public_code') else '{}' end
      from public.audit_events e
      left join public.dispensations d on e.event_type='dispensations.insert' and d.id=e.entity_id
      left join public.pharmacies ph on ph.id=d.pharmacy_id
      where e.entity_type in ('prescriptions','prescription_items','dispensations')
        and (d.id is null or d.access_method<>'public_code'
             or not exists(select 1 from rx_private.fills where prescription_id=d.prescription_id and completes))
      union all
      select id,filled_at,null,case when completes then 'prescription.dispensed' else 'prescription.partial_fill' end,
        prescription_id,jsonb_build_object('pharmacy',pharmacy_label,'self_reported',true,
          'quantities',(select jsonb_agg(jsonb_build_object('item_id',item_id,'quantity',quantity) order by item_id)
                         from rx_private.fill_items where fill_id=f.id))
      from rx_private.fills f
    ) timeline order by at desc,id offset greatest(coalesce(p_offset,0),0) limit 51
  ) t left join rx_private.admin_accounts a on a.user_id=t.actor_id
      left join public.prescribers p on p.user_id=t.actor_id);
end;
$$;

revoke all on function public.rx_password_change_required(),public.rx_admin_identity(),public.rx_admin_doctors(),
  public.rx_admin_auth_target(text,uuid),public.rx_admin_save_doctor(uuid,uuid,text,text,text,boolean,text,text),
  public.rx_admin_doctor_status(uuid,boolean),public.rx_admin_find_prescriptions(text,text,uuid,uuid,date,date,text,integer),
  public.rx_admin_prescription(uuid),public.rx_admin_activity(integer) from public,anon,authenticated,service_role;
grant execute on function public.rx_password_change_required(),public.rx_admin_identity(),public.rx_admin_doctors(),
  public.rx_admin_auth_target(text,uuid),public.rx_admin_save_doctor(uuid,uuid,text,text,text,boolean,text,text),
  public.rx_admin_doctor_status(uuid,boolean),public.rx_admin_find_prescriptions(text,text,uuid,uuid,date,date,text,integer),
  public.rx_admin_prescription(uuid),public.rx_admin_activity(integer) to authenticated;

create or replace function public.get_prescriber_context() returns jsonb
language plpgsql security definer set search_path='' as $$
declare target uuid;
begin
 target:=rx_private.doctor_clinic();
 if target is null then return jsonb_build_object('state','unauthorized'); end if;
 return (select jsonb_build_object('state','verified','doctor_id',d.user_id,'doctor_name',d.display_name,'clinic_id',c.id,'clinic_name',c.name,
 'doctor_name_he',d.display_name_he,'doctor_name_en',d.display_name_en,'clinic_name_he',c.name_he,'clinic_name_en',c.name_en,
 'medical_license_number',d.medical_license_number,'entitled',exists(select 1 from public.clinic_entitlements e where e.clinic_id=c.id and e.is_active and e.starts_at<=clock_timestamp() and (e.ends_at is null or e.ends_at>clock_timestamp())))
 from public.prescribers d join public.clinics c on c.id=target where d.user_id=auth.uid());
end;
$$;

create or replace function rx_private.public_sheet(p_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('doctor_name',coalesce(d.display_name,f.result->>'doctor_name'),'clinic_name',coalesce(c.name,f.result->>'clinic_name'),
    'doctor_name_he',d.display_name_he,'doctor_name_en',d.display_name_en,'clinic_name_he',c.name_he,'clinic_name_en',c.name_en,
    'allergy_test_done',p.allergy_test_done,'medical_license_number',p.medical_license_number)
  from public.prescriptions p
  left join public.prescribers d on d.user_id=p.doctor_user_id
  left join rx_private.patient_clinics pc on pc.patient_id=p.patient_id
  left join public.clinics c on c.id=pc.clinic_id
  left join rx_private.form_receipts f on f.prescription_id=p.id
  where p.id=p_id;
$$;
grant rx_form_executor to current_user with inherit false,set true;
grant create on schema public to rx_form_executor;
grant select(medical_license_number) on public.prescriptions to rx_form_executor;
set local role rx_form_executor;
create or replace function public.issue_form_prescription(p_request_id uuid,p_payload jsonb,p_confirmed boolean) returns jsonb
language plpgsql security definer set search_path='' set timezone='UTC' set lock_timeout='3s' set statement_timeout='8s' as $$
declare actor uuid:=rx_private.lifecycle_actor_id(); clinic uuid; identity jsonb; patient uuid; prescription uuid; version timestamptz; item jsonb; field text; n integer:=0; fingerprint text; receipt rx_private.form_receipts; result jsonb; review jsonb; allergy boolean;
begin
 clinic:=rx_private.assert_clinic_access(false);
 if p_request_id is null or p_confirmed is distinct from true or p_payload is null or jsonb_typeof(p_payload) is distinct from 'object' or p_payload-array['name','identifier','notes','items','allergy_test']<>'{}'::jsonb or jsonb_typeof(p_payload->'identifier') is distinct from 'string' then raise exception 'Invalid form' using errcode='22023'; end if;
 if p_payload ? 'allergy_test' and jsonb_typeof(p_payload->'allergy_test') is distinct from 'boolean' then raise exception 'Invalid form' using errcode='22023'; end if;
 allergy:=(p_payload->>'allergy_test')::boolean;
 identity:=jsonb_build_object('country','IL','type','national_id','identifier',rx_private.normalize_il_id(p_payload->>'identifier'));
 if jsonb_typeof(p_payload->'name') is distinct from 'string' or length(btrim(p_payload->>'name')) not between 1 and 200 or jsonb_typeof(p_payload->'notes') is distinct from 'string' or length(p_payload->>'notes')>4000 or jsonb_typeof(p_payload->'items') is distinct from 'array' or jsonb_array_length(p_payload->'items') not between 1 and 30 then raise exception 'Invalid form' using errcode='22023'; end if;
 fingerprint:=encode(extensions.digest(p_payload::text,'sha256'),'hex');
 perform pg_advisory_xact_lock(hashtextextended(actor::text||p_request_id::text,9));
 select * into receipt from rx_private.form_receipts where actor_id=actor and request_id=p_request_id;
 if found then
   if receipt.fingerprint<>fingerprint then raise exception 'Request changed' using errcode='PT409'; end if;
   return receipt.result||jsonb_build_object('replayed',true);
 end if;
 perform rx_private.assert_clinic_access(true);
 for item in select value from jsonb_array_elements(p_payload->'items') loop
   if jsonb_typeof(item) is distinct from 'object' or item-array['medication_name','strength','dose','frequency','duration','quantity','special_instructions']<>'{}'::jsonb then raise exception 'Invalid medication' using errcode='22023'; end if;
   foreach field in array array['medication_name','strength','dose','frequency','duration','special_instructions'] loop
     if jsonb_typeof(item->field) is distinct from 'string' or length(item->>field)>(case field when 'strength' then 120 when 'duration' then 120 when 'special_instructions' then 2000 else 200 end) or (field<>'special_instructions' and length(btrim(item->>field))=0) then raise exception 'Invalid medication' using errcode='22023'; end if;
   end loop;
   if jsonb_typeof(item->'quantity') is distinct from 'number' or item->>'quantity'!~'^[1-9][0-9]{0,6}$' or (item->>'quantity')::numeric>1000000 then raise exception 'Invalid quantity' using errcode='22023'; end if;
 end loop;
 insert into public.patients(name) values(btrim(p_payload->>'name')) returning id into patient;
 insert into rx_private.patient_identities values(patient,identity->>'country',identity->>'type',identity->>'identifier');
 insert into public.prescriptions(patient_id,doctor_user_id,doctor_notes,allergy_test_done) values(patient,actor,nullif(p_payload->>'notes',''),allergy) returning id,updated_at into prescription,version;
 for item in select value from jsonb_array_elements(p_payload->'items') loop
   insert into public.prescription_items(prescription_id,medication_name,strength,dose,frequency,duration,quantity,special_instructions,sort_order) values(prescription,item->>'medication_name',item->>'strength',item->>'dose',item->>'frequency',item->>'duration',(item->>'quantity')::integer,nullif(item->>'special_instructions',''),n);
   n:=n+1;
 end loop;
 review:=rx_private.review_payload(prescription);
 result:=public.issue_doctor_prescription(prescription,version,encode(extensions.digest(review::text,'sha256'),'hex'),p_request_id)-'reference';
 result:=result||jsonb_build_object('doctor_id',actor,'clinic_id',clinic,'doctor_name',(select display_name from public.prescribers where user_id=actor),'clinic_name',(select name from public.clinics where id=clinic),'allergy_test_done',allergy,
   'medical_license_number',(select medical_license_number from public.prescriptions where id=prescription));
 insert into rx_private.form_receipts values(actor,p_request_id,fingerprint,prescription,clinic,result);
 return result;
exception when unique_violation then raise exception 'Request conflict' using errcode='PT409';
end;
$$;
reset role;
revoke create on schema public from rx_form_executor;
revoke rx_form_executor from current_user;

create or replace function rx_private.assert_clinic_access(p_paid boolean default false) returns uuid
language plpgsql volatile security definer set search_path='' as $$
declare target uuid;
begin
 if auth.jwt()->>'role' is distinct from 'authenticated' or not rx_private.has_active_session() then raise exception 'Session required' using errcode='42501'; end if;
 select m.clinic_id into target from public.app_users u join public.prescribers d on d.user_id=u.id
 join public.clinic_memberships m on m.user_id=u.id join public.clinics c on c.id=m.clinic_id
 where u.id=auth.uid() and u.role='doctor' and u.is_active and d.approved and m.is_active and c.is_active for share of u,d,m,c;
 if target is null or not rx_private.has_active_session() then raise exception 'Prescriber unavailable' using errcode='42501'; end if;
 if p_paid then
   perform 1 from public.clinic_entitlements where clinic_id=target and is_active and starts_at<=clock_timestamp() and (ends_at is null or ends_at>clock_timestamp()) for share;
   if not found then raise exception 'Entitlement inactive' using errcode='PT402'; end if;
 end if;
 return target;
end;
$$;
create or replace function rx_private.public_fill_state(p_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  with legacy as (
    select d.dispensed_at, coalesce(d.pharmacy_label, ph.name) as label, d.access_method as source
    from public.dispensations d left join public.pharmacies ph on ph.id = d.pharmacy_id
    where d.prescription_id = p_id and not exists (select 1 from rx_private.fills f where f.prescription_id = p_id and f.completes)
  ), items as (
    select i.id, i.sort_order, i.medication_name, i.strength, i.dose, i.frequency, i.duration, i.quantity, i.special_instructions,
      case when exists (select 1 from legacy) then i.quantity
           else coalesce((select sum(fi.quantity) from rx_private.fill_items fi where fi.item_id = i.id), 0)::integer end as filled
    from public.prescription_items i where i.prescription_id = p_id
  ), history as (
    select f.filled_at as at, f.pharmacy_label as pharmacy, f.completes as complete, true as self_reported,
      (select jsonb_agg(jsonb_build_object('medication_name', i.medication_name, 'quantity', fi.quantity) order by i.sort_order, i.id)
       from rx_private.fill_items fi join public.prescription_items i on i.id = fi.item_id where fi.fill_id = f.id) as items
    from rx_private.fills f where f.prescription_id = p_id
    union all
    select l.dispensed_at, l.label, true, l.source='public_code',
      (select jsonb_agg(jsonb_build_object('medication_name', i.medication_name, 'quantity', i.quantity - given.qty) order by i.sort_order, i.id)
       from public.prescription_items i cross join lateral (select coalesce(sum(fi.quantity),0) as qty from rx_private.fill_items fi where fi.item_id=i.id) given
       where i.prescription_id = p_id and i.quantity > given.qty)
    from legacy l
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id, 'medication_name', medication_name, 'strength', strength, 'dose', dose, 'frequency', frequency,
        'duration', duration, 'quantity', quantity, 'special_instructions', special_instructions,
        'filled', least(filled, quantity), 'remaining', greatest(quantity - filled, 0)) order by sort_order, id) from items), '[]'::jsonb),
    'history', coalesce((select jsonb_agg(jsonb_build_object('at', at, 'pharmacy', pharmacy, 'complete', complete, 'self_reported', self_reported, 'items', coalesce(items, '[]'::jsonb)) order by at) from history), '[]'::jsonb),
    'fills', (select count(*) from rx_private.fills where prescription_id = p_id),
    'complete', exists (select 1 from public.dispensations where prescription_id = p_id),
    'dispensed_at', (select dispensed_at from public.dispensations where prescription_id = p_id)
  );
$$;

grant execute on function rx_private.public_sheet(uuid) to rx_pharmacy_executor;
grant rx_pharmacy_executor to current_user with inherit false, set true;
grant create on schema public to rx_pharmacy_executor;
set local role rx_pharmacy_executor;
create or replace function public.lookup_pharmacy_prescription(p_reference text) returns jsonb
language plpgsql volatile security definer set search_path='' set timezone='UTC' set lock_timeout='3s' set statement_timeout='8s' as $$
declare c record; resolved record; p record; token uuid; completion timestamptz; checked timestamptz; items jsonb; patient jsonb;
begin
  select * into c from rx_private.pharmacy_context();
  if not rx_private.consume_pharmacy_limit('lookup') then return rx_private.pharmacy_failure('PT429'); end if;
  begin
    select * into resolved from rx_private.resolve_pharmacy_reference(p_reference);
    if not found then return rx_private.pharmacy_failure('PT404'); end if;
  exception when invalid_parameter_value then return rx_private.pharmacy_failure('PT404');
    when sqlstate 'PT503' then return rx_private.pharmacy_failure('PT503');
  end;
  insert into rx_private.pharmacy_lookups(actor_id,pharmacy_id,session_id,prescription_id,expected_version,fills_seen)
    values(c.actor_id,c.pharmacy_id,c.session_id,resolved.id,resolved.version,(rx_private.public_fill_state(resolved.id)->>'fills')::int) returning id into token;
  select id,patient_id,status,updated_at,issued_at,expires_at into p from public.prescriptions where id=resolved.id for update;
  perform rx_private.pharmacy_context(true);
  checked:=clock_timestamp();
  select dispensed_at into completion from public.dispensations where prescription_id=p.id;
  if completion is not null then return jsonb_build_object('state','dispensed','dispensed_at',completion,'database_time',checked); end if;
  if p.status='cancelled' then return jsonb_build_object('state','cancelled','database_time',checked); end if;
  if p.status<>'issued' or p.expires_at is null or p.expires_at<=checked then return jsonb_build_object('state','expired','database_time',checked); end if;
  select jsonb_build_object('name',name,'patient_identifier',patient_identifier) into patient from public.patients where id=p.patient_id;
  items:=rx_private.public_fill_state(p.id);
  return jsonb_build_object('state','eligible','prescription_id',p.id,'lookup_id',token,'confirmation_expires_at',(select expires_at from rx_private.pharmacy_lookups where id=token),
    'issued_at',p.issued_at,'expires_at',p.expires_at,'database_time',checked,'patient',patient,'items',items->'items','history',items->'history') || rx_private.public_sheet(p.id);
end;
$$;

reset role;
revoke create on schema public from rx_pharmacy_executor;
revoke rx_pharmacy_executor from current_user;
grant rx_lifecycle_executor to current_user with inherit false, set true;
grant create on schema public to rx_lifecycle_executor;
grant select(medical_license_number) on public.prescriptions to rx_lifecycle_executor;
set local role rx_lifecycle_executor;
create or replace function public.get_doctor_lifecycle(p_id uuid) returns jsonb
language plpgsql security definer set search_path='' set timezone='UTC' set lock_timeout='3s' set statement_timeout='8s' as $$
declare p public.prescriptions; cancellation jsonb; checked timestamptz;
begin
  perform rx_private.assert_lifecycle_doctor();
  select * into p from public.prescriptions where id=p_id and doctor_user_id=rx_private.lifecycle_actor_id();
  if not found then raise exception 'Prescription unavailable' using errcode='42501'; end if;
  select jsonb_build_object('reason',reason,'cancelled_at',cancelled_at) into cancellation
    from rx_private.cancellation_receipts where prescription_id=p_id;
  checked:=clock_timestamp();
  return jsonb_build_object('status',case when p.status='issued' and p.expires_at<=checked then 'expired' else p.status::text end,
    'issued_at',p.issued_at,'expires_at',p.expires_at,'cancellation',cancellation,'medical_license_number',p.medical_license_number,
    'dispensed',exists(select 1 from public.dispensations where prescription_id=p_id),'database_time',checked);
end;
$$;

reset role;
revoke create on schema public from rx_lifecycle_executor;
revoke rx_lifecycle_executor from current_user;
commit;
