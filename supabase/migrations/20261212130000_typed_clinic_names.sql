begin;

create function public.rx_admin_save_doctor_with_clinic_name(
  p_id uuid,p_clinic_name text,p_he text,p_en text,p_license text,p_create boolean,
  p_email text default null,p_version text default null
) returns void
language plpgsql security definer set search_path='' as $$
declare
  clinic_name text := btrim(regexp_replace(p_clinic_name,'[[:space:]]+',' ','g'));
  normalized_name text := lower(clinic_name);
  matches uuid[];
  clinic_id uuid;
begin
  perform rx_private.require_admin();
  if coalesce(length(clinic_name),0) not between 1 and 160 or clinic_name ~ '[[:cntrl:]]' then
    raise exception 'Invalid clinic name' using errcode='22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('rx-clinic-name:'||normalized_name,0));
  select array_agg(c.id) into matches
    from public.clinics c
    where normalized_name in (
      lower(btrim(regexp_replace(c.name,'[[:space:]]+',' ','g'))),
      lower(btrim(regexp_replace(c.name_he,'[[:space:]]+',' ','g'))),
      lower(btrim(regexp_replace(c.name_en,'[[:space:]]+',' ','g')))
    );

  if cardinality(matches)>1 then
    if not p_create then
      select m.clinic_id into clinic_id from public.clinic_memberships m
        where m.user_id=p_id and m.clinic_id=any(matches);
    end if;
    if clinic_id is null then
      raise exception 'Clinic name is ambiguous' using errcode='PT422';
    end if;
  elsif matches is null then
    insert into public.clinics(name) values(clinic_name) returning id into clinic_id;
  else
    clinic_id := matches[1];
  end if;

  perform public.rx_admin_save_doctor(p_id,clinic_id,p_he,p_en,p_license,p_create,p_email,p_version);
end;
$$;

revoke all on function public.rx_admin_save_doctor_with_clinic_name(uuid,text,text,text,text,boolean,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.rx_admin_save_doctor_with_clinic_name(uuid,text,text,text,text,boolean,text,text)
  to authenticated;

commit;
