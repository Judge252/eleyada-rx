-- Keep p_paid and entitled for existing callers. Verified enrollment grants prescribing access.
create or replace function rx_private.assert_clinic_access(p_paid boolean default false) returns uuid
language plpgsql volatile security definer set search_path='' as $$
declare target uuid;
begin
 if auth.jwt()->>'role' is distinct from 'authenticated' or not rx_private.has_active_session() then raise exception 'Session required' using errcode='42501'; end if;
 select m.clinic_id into target from public.app_users u join public.prescribers d on d.user_id=u.id
 join public.clinic_memberships m on m.user_id=u.id join public.clinics c on c.id=m.clinic_id
 where u.id=auth.uid() and u.role='doctor' and u.is_active and d.approved and m.is_active and c.is_active for share of u,d,m,c;
 if target is null or not rx_private.has_active_session() then raise exception 'Prescriber unavailable' using errcode='42501'; end if;
 return target;
end;
$$;

create or replace function public.get_prescriber_context() returns jsonb
language plpgsql security definer set search_path='' as $$
declare target uuid;
begin
 target:=rx_private.doctor_clinic();
 if target is null then return jsonb_build_object('state','unauthorized'); end if;
 return (select jsonb_build_object('state','verified','doctor_id',d.user_id,'doctor_name',d.display_name,'clinic_id',c.id,'clinic_name',c.name,
 'doctor_name_he',d.display_name_he,'doctor_name_en',d.display_name_en,'clinic_name_he',c.name_he,'clinic_name_en',c.name_en,
 'medical_license_number',d.medical_license_number,'entitled',true)
 from public.prescribers d join public.clinics c on c.id=target where d.user_id=auth.uid());
end;
$$;
