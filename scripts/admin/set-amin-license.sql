\set ON_ERROR_STOP on
begin;
create temporary table target(user_id uuid, username text, email_domain text, clinic_id uuid, admin_id uuid) on commit drop;
insert into target values (:'doctor_id',:'username',:'login_domain',:'clinic_id',:'admin_id');

do $$
declare
  verified target;
  old_license text;
begin
  select * into strict verified from target;
  if not exists(select 1 from rx_private.admin_accounts where user_id=verified.admin_id and is_active)
     or not exists(select 1 from auth.users a join public.app_users u on u.id=a.id
       join public.clinic_memberships m on m.user_id=u.id
       where a.id=verified.user_id and a.email_confirmed_at is not null
       and lower(a.email)=lower(verified.username||'@'||verified.email_domain)
       and u.role='doctor' and m.clinic_id=verified.clinic_id) then
    raise exception 'Verified doctor login, clinic, and admin identity must match';
  end if;
  perform 1 from public.app_users where id=verified.user_id for update;
  perform 1 from public.clinic_memberships
    where user_id=verified.user_id and clinic_id=verified.clinic_id for share;
  if not found then raise exception 'Clinic changed during verification'; end if;
  select medical_license_number into strict old_license from public.prescribers
    where user_id=verified.user_id for update;
  if old_license='1204990' then return; end if;
  if old_license is not null then raise exception 'An existing different license needs review'; end if;
  update public.prescribers set medical_license_number='1204990' where user_id=verified.user_id;
  insert into rx_private.admin_events(actor_id,event,subject_id,changes) values
    (verified.admin_id,'doctor.profile_changed',verified.user_id,
     jsonb_build_object('before',jsonb_build_object('license',old_license),
                        'after',jsonb_build_object('license','1204990')));
end;
$$;
commit;
