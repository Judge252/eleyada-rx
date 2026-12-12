\set ON_ERROR_STOP on
begin;
create temporary table verified_admin(user_id uuid primary key, email text unique, name text) on commit drop;
insert into verified_admin values
  (:'first_id',lower(:'first_email'),:'first_name'),
  (:'second_id',lower(:'second_email'),:'second_name');

do $$
begin
  if exists (select 1 from verified_admin v
    left join auth.users a on a.id=v.user_id and lower(a.email)=v.email and a.email_confirmed_at is not null
    where a.id is null or btrim(v.name)='' or exists (select 1 from public.app_users u where u.id=v.user_id)
  ) then raise exception 'An admin identity does not match a confirmed, separate Auth account'; end if;

  insert into rx_private.admin_accounts(user_id,display_name)
    select user_id,btrim(name) from verified_admin
    on conflict(user_id) do nothing;
  if exists (select 1 from verified_admin v join rx_private.admin_accounts a using(user_id)
    where a.display_name<>btrim(v.name) or not a.is_active) then
    raise exception 'An existing admin mapping differs from the reviewed bootstrap';
  end if;
end;
$$;
commit;
