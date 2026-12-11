begin;
alter table rx_private.pharmacy_lookups add column fills_seen integer;
grant execute on function rx_private.public_fill_state(uuid) to rx_pharmacy_executor;
create or replace function rx_private.public_fill_state(p_id uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  with legacy as (
    select d.dispensed_at, coalesce(d.pharmacy_label, ph.name) as label
    from public.dispensations d left join public.pharmacies ph on ph.id = d.pharmacy_id
    where d.prescription_id = p_id and not exists (select 1 from rx_private.fills f where f.prescription_id = p_id and f.completes)
  ), items as (
    select i.id, i.sort_order, i.medication_name, i.strength, i.dose, i.frequency, i.duration, i.quantity, i.special_instructions,
      case when exists (select 1 from legacy) then i.quantity
           else coalesce((select sum(fi.quantity) from rx_private.fill_items fi where fi.item_id = i.id), 0)::integer end as filled
    from public.prescription_items i where i.prescription_id = p_id
  ), history as (
    select f.filled_at as at, f.pharmacy_label as pharmacy, f.completes as complete,
      (select jsonb_agg(jsonb_build_object('medication_name', i.medication_name, 'quantity', fi.quantity) order by i.sort_order, i.id)
       from rx_private.fill_items fi join public.prescription_items i on i.id = fi.item_id where fi.fill_id = f.id) as items
    from rx_private.fills f where f.prescription_id = p_id
    union all
    select l.dispensed_at, l.label, true,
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
    'history', coalesce((select jsonb_agg(jsonb_build_object('at', at, 'pharmacy', pharmacy, 'complete', complete, 'items', coalesce(items, '[]'::jsonb)) order by at) from history), '[]'::jsonb),
    'fills', (select count(*) from rx_private.fills where prescription_id = p_id),
    'complete', exists (select 1 from public.dispensations where prescription_id = p_id),
    'dispensed_at', (select dispensed_at from public.dispensations where prescription_id = p_id)
  );
$$;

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
    'issued_at',p.issued_at,'expires_at',p.expires_at,'database_time',checked,'patient',patient,'items',items->'items','history',items->'history');
end;
$$;

create or replace function public.dispense_pharmacy_prescription(p_lookup_id uuid,p_prescription_id uuid,p_request_id uuid,p_identity_confirmed boolean,p_full_confirmed boolean)
returns jsonb language plpgsql volatile security definer set search_path='' set timezone='UTC' set lock_timeout='3s' set statement_timeout='8s' as $$
declare c record; l rx_private.pharmacy_lookups; r rx_private.dispensing_receipts; p record; d public.dispensations; checked timestamptz;
begin
  select * into c from rx_private.pharmacy_context();
  if not rx_private.consume_pharmacy_limit('dispense') then return rx_private.pharmacy_failure('PT429'); end if;
  begin
    if p_lookup_id is null or p_prescription_id is null or p_request_id is null or p_identity_confirmed is distinct from true or p_full_confirmed is distinct from true then
      raise exception 'Invalid confirmation' using errcode='22023';
    end if;
    select * into l from rx_private.pharmacy_lookups where id=p_lookup_id and actor_id=c.actor_id and pharmacy_id=c.pharmacy_id;
    if not found or l.prescription_id<>p_prescription_id then raise exception 'Confirmation changed' using errcode='PT409'; end if;
    select * into r from rx_private.dispensing_receipts where prescription_id=p_prescription_id;
    if found then
      if (r.request_id,r.lookup_id,r.actor_id,r.pharmacy_id) is distinct from (p_request_id,p_lookup_id,c.actor_id,c.pharmacy_id) then raise exception 'Request conflict' using errcode='PT409'; end if;
      select * into d from public.dispensations where id=r.dispensation_id;
      perform rx_private.pharmacy_context(true);
      return jsonb_build_object('state','dispensed','id',d.id,'prescription_id',d.prescription_id,'dispensed_at',d.dispensed_at,'replayed',true);
    end if;
    if l.session_id<>c.session_id or l.expires_at<=clock_timestamp() then raise exception 'Confirmation expired' using errcode='PT409'; end if;
    -- Same parent lock as doctor cancellation and the existing dispensation guard.
    select id,patient_id,status,updated_at,issued_at,expires_at into p from public.prescriptions where id=p_prescription_id for update;
    if not found then raise exception 'Confirmation expired' using errcode='PT409'; end if;
    perform rx_private.pharmacy_context(true);
    -- A competing commit can have completed while this call waited for the parent.
    select * into r from rx_private.dispensing_receipts where prescription_id=p_prescription_id;
    if found then
      if (r.request_id,r.lookup_id,r.actor_id,r.pharmacy_id) is distinct from (p_request_id,p_lookup_id,c.actor_id,c.pharmacy_id) then raise exception 'Request conflict' using errcode='PT409'; end if;
      select * into d from public.dispensations where id=r.dispensation_id;
      return jsonb_build_object('state','dispensed','id',d.id,'prescription_id',d.prescription_id,'dispensed_at',d.dispensed_at,'replayed',true);
    end if;
    checked:=clock_timestamp();
    if l.expires_at<=checked or p.status<>'issued' or p.updated_at<>l.expected_version or p.expires_at is null or p.expires_at<=checked
      or l.fills_seen is distinct from (rx_private.public_fill_state(p.id)->>'fills')::integer
      or exists(select 1 from public.dispensations where prescription_id=p.id) then raise exception 'Prescription no longer eligible' using errcode='PT409'; end if;
    insert into public.dispensations(prescription_id,pharmacy_id,pharmacist_user_id,dispensed_at)
      values(p.id,c.pharmacy_id,c.actor_id,checked) returning * into d;
    insert into rx_private.dispensing_receipts(request_id,lookup_id,prescription_id,dispensation_id,actor_id,pharmacy_id,identity_confirmed,full_confirmed)
      values(p_request_id,p_lookup_id,p.id,d.id,c.actor_id,c.pharmacy_id,p_identity_confirmed,p_full_confirmed);
    return jsonb_build_object('state','dispensed','id',d.id,'prescription_id',d.prescription_id,'dispensed_at',d.dispensed_at,'replayed',false);
  exception when sqlstate 'PT409' or unique_violation or check_violation then return rx_private.pharmacy_failure('PT409');
    when invalid_parameter_value then return rx_private.pharmacy_failure('22023');
  end;
end;
$$;
reset role;
revoke create on schema public from rx_pharmacy_executor;
revoke rx_pharmacy_executor from current_user;

grant rx_public_executor to current_user with inherit false, set true;
grant create on schema public to rx_public_executor;
set local role rx_public_executor;
create or replace function public.public_fill_prescription(p_lookup_id uuid,p_prescription_id uuid,p_request_id uuid,p_identity_confirmed boolean,p_items jsonb,p_pharmacy_label text)
returns jsonb language plpgsql volatile security definer set search_path='' set timezone='UTC' set lock_timeout='3s' set statement_timeout='8s' as $$
declare l rx_private.public_lookups; f rx_private.fills; p record; st jsonb; it jsonb; checked timestamptz; fill uuid; rem integer; requested integer:=0; left_total integer;
  label text:=nullif(btrim(coalesce(p_pharmacy_label,'')),'');
begin
  perform set_config('response.headers','[{"Cache-Control":"private, no-store, max-age=0"},{"Pragma":"no-cache"}]',true);
  if nullif(btrim(coalesce(nullif(current_setting('request.headers',true),'')::jsonb->>'prefer','')),'') is not null then
    raise exception 'Request preferences are not supported' using errcode='42501';
  end if;
  if not rx_private.consume_public_limit('public_dispense_global','all',600,interval '1 hour') then return rx_private.public_failure('PT429'); end if;
  if p_lookup_id is not null and not rx_private.consume_public_limit('public_dispense_lookup',p_lookup_id::text,20,interval '1 hour') then return rx_private.public_failure('PT429'); end if;
  begin
    if p_lookup_id is null or p_prescription_id is null or p_request_id is null or p_identity_confirmed is distinct from true
      or label is null or length(label)<2 or length(label)>120 or label ~ '[[:cntrl:]]'
      or p_items is null or jsonb_typeof(p_items)<>'array' or jsonb_array_length(p_items) not between 1 and 50 then
      raise exception 'Invalid fill' using errcode='22023'; end if;
    for it in select value from jsonb_array_elements(p_items) loop
      if jsonb_typeof(it)<>'object' or (select array_agg(k order by k) from jsonb_object_keys(it) k)<>array['item_id','quantity']
        or jsonb_typeof(it->'item_id')<>'string' or (it->>'item_id')!~'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or jsonb_typeof(it->'quantity')<>'number' or (it->>'quantity')!~'^[0-9]{1,7}$' or (it->>'quantity')::integer<1 then
        raise exception 'Invalid fill item' using errcode='22023'; end if;
    end loop;
    if (select count(distinct value->>'item_id') from jsonb_array_elements(p_items))<>jsonb_array_length(p_items) then
      raise exception 'Duplicate fill item' using errcode='22023'; end if;
    select * into l from rx_private.public_lookups where id=p_lookup_id;
    if not found or l.prescription_id<>p_prescription_id then raise exception 'Confirmation changed' using errcode='PT409'; end if;
    perform set_config('rx.public_rx',l.prescription_id::text,true);
    select id,status,updated_at,expires_at into p from public.prescriptions where id=p_prescription_id for update;
    if not found then raise exception 'Confirmation expired' using errcode='PT409'; end if;
    select * into f from rx_private.fills where request_id=p_request_id;
    if found then
      if (f.lookup_id,f.prescription_id,f.pharmacy_label) is distinct from (p_lookup_id,p_prescription_id,label)
        or (select jsonb_object_agg(item_id,quantity) from rx_private.fill_items where fill_id=f.id)
           is distinct from (select jsonb_object_agg(value->>'item_id',value->'quantity') from jsonb_array_elements(p_items)) then raise exception 'Request conflict' using errcode='PT409'; end if;
      return rx_private.public_fill_receipt(f.id)||jsonb_build_object('replayed',true);
    end if;
    checked:=clock_timestamp();
    st:=rx_private.public_fill_state(p.id);
    if l.expires_at<=checked or p.status<>'issued' or p.updated_at<>l.expected_version or p.expires_at is null or p.expires_at<=checked
      or (st->>'complete')::boolean or l.fills_seen is null or (st->>'fills')::integer<>l.fills_seen then
      raise exception 'Prescription changed since lookup' using errcode='PT409'; end if;
    for it in select value from jsonb_array_elements(p_items) loop
      select (x->>'remaining')::integer into rem from jsonb_array_elements(st->'items') x where x->>'id'=it->>'item_id';
      if rem is null or (it->>'quantity')::integer>rem then raise exception 'Quantity exceeds remaining' using errcode='22023'; end if;
      requested:=requested+(it->>'quantity')::integer;
    end loop;
    select coalesce(sum((x->>'remaining')::integer),0)-requested into left_total from jsonb_array_elements(st->'items') x;
    insert into rx_private.fills(request_id,lookup_id,prescription_id,filled_at,pharmacy_label,completes,identity_confirmed)
      values(p_request_id,p_lookup_id,p.id,checked,label,left_total=0,true) returning id into fill;
    insert into rx_private.fill_items(fill_id,item_id,quantity)
      select fill,(value->>'item_id')::uuid,(value->>'quantity')::integer from jsonb_array_elements(p_items);
    if left_total=0 then
      insert into public.dispensations(prescription_id,dispensed_at,access_method,pharmacy_label) values(p.id,checked,'public_code',label);
    end if;
    return rx_private.public_fill_receipt(fill)||jsonb_build_object('replayed',false);
  exception when sqlstate 'PT409' or unique_violation or check_violation or foreign_key_violation then return rx_private.public_failure('PT409');
    when invalid_parameter_value then return rx_private.public_failure('22023');
  end;
end;
$$;
reset role;
revoke create on schema public from rx_public_executor;
revoke rx_public_executor from current_user;
commit;
