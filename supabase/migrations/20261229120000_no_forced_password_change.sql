-- The password an administrator creates is now the doctor's password: no forced change at first sign-in.
-- Creation and reset store rx_password_pending=false; accounts still waiting for a change are released.
begin;

create or replace function rx_private.guard_admin_password_change() returns trigger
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
       or new.raw_app_meta_data->'rx_password_pending' is distinct from 'false'::jsonb then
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

create or replace function public.rx_admin_save_doctor(p_id uuid,p_clinic uuid,p_he text,p_en text,p_license text,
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
      and a.raw_app_meta_data->'rx_password_pending'='false'::jsonb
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

update auth.users a set raw_app_meta_data=jsonb_set(a.raw_app_meta_data,'{rx_password_pending}','false'::jsonb)
where a.raw_app_meta_data->'rx_password_pending'='true'::jsonb
  and exists(select 1 from public.app_users u where u.id=a.id and u.role='doctor');
commit;
