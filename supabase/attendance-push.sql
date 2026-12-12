-- Run once on the shared attendance database.
create table private.att_push_config (
  singleton boolean primary key default true check (singleton),
  vapid jsonb,
  dispatch_key text not null default encode(extensions.gen_random_bytes(32), 'hex')
);
insert into private.att_push_config default values;
create table private.att_push_devices (
  device_hash text primary key,
  audience text not null check (audience in ('member','visitor')),
  member_id uuid references public.attendance_members(id) on delete cascade,
  subscription jsonb not null,
  created_at timestamptz not null default now(),
  check ((audience = 'member') = (member_id is not null))
);
create unique index att_push_endpoint on private.att_push_devices ((subscription->>'endpoint'));
create index att_push_member on private.att_push_devices(member_id) where member_id is not null;
create table private.att_push_visitors (
  visitor_id uuid references public.attendance_visitors(id) on delete cascade,
  device_hash text references private.att_push_devices on delete cascade,
  primary key (visitor_id, device_hash)
);
create table private.att_push_confirmations (
  id uuid primary key default gen_random_uuid(),
  response_id uuid unique references public.attendance_responses(id) on delete cascade,
  visitor_id uuid unique references public.attendance_visitors(id) on delete cascade,
  event_id uuid not null references public.attendance_events(id) on delete cascade,
  confirmed_at timestamptz not null default now(),
  check (num_nonnulls(response_id,visitor_id) = 1)
);
create table private.att_push_deliveries (
  id uuid primary key default gen_random_uuid(),
  confirmation_id uuid not null references private.att_push_confirmations on delete cascade,
  device_hash text not null references private.att_push_devices on delete cascade,
  next_try timestamptz default now(),
  lease uuid,
  attempts integer not null default 0,
  unique(confirmation_id,device_hash)
);
create index att_push_due on private.att_push_deliveries(next_try) where next_try is not null;
create index att_push_delivery_device on private.att_push_deliveries(device_hash);
create index att_push_visitor_device on private.att_push_visitors(device_hash);
create index att_push_confirmation_event on private.att_push_confirmations(event_id);

create function private.att_push_transition() returns trigger
language plpgsql security definer set search_path = '' as $$
declare confirmation uuid;
begin
  if tg_table_name = 'attendance_responses' then
    if tg_op = 'UPDATE' and old.status = new.status and old.member_id = new.member_id and old.event_id = new.event_id then return new; end if;
    delete from private.att_push_confirmations where response_id = new.id;
    if new.status = 'yes' then
      insert into private.att_push_confirmations(response_id,event_id) values(new.id,new.event_id) returning id into confirmation;
      insert into private.att_push_deliveries(confirmation_id,device_hash)
        select confirmation,device_hash from private.att_push_devices where member_id = new.member_id;
    end if;
  else
    if tg_op = 'UPDATE' and (old.status = 'approved' and not coalesce(old.waitlist,false)) =
        (new.status = 'approved' and not coalesce(new.waitlist,false)) and old.event_id = new.event_id then return new; end if;
    delete from private.att_push_confirmations where visitor_id = new.id;
    if new.status = 'approved' and not coalesce(new.waitlist,false) then
      insert into private.att_push_confirmations(visitor_id,event_id) values(new.id,new.event_id) returning id into confirmation;
      insert into private.att_push_deliveries(confirmation_id,device_hash)
        select confirmation,device_hash from private.att_push_visitors where visitor_id = new.id;
    end if;
  end if;
  return new;
end $$;
create trigger att_push_member_confirmed after insert or update of status,member_id,event_id on public.attendance_responses
for each row execute function private.att_push_transition();
create trigger att_push_visitor_confirmed after insert or update of status,waitlist,event_id on public.attendance_visitors
for each row execute function private.att_push_transition();

create function public.att_push_keys(candidate jsonb default null) returns jsonb
language plpgsql set search_path = '' as $$
begin
  if candidate is not null then
    update private.att_push_config set vapid=candidate where singleton and vapid is null;
  end if;
  return (select vapid from private.att_push_config where singleton);
end $$;

create function public.att_push_register(device text, audience_name text, subscription_data jsonb, owner_id uuid)
returns void language plpgsql set search_path = '' as $$
begin
  -- A change of account or endpoint invalidates bindings and queued messages for the old device.
  delete from private.att_push_devices d where d.device_hash=device
    and (d.member_id is distinct from owner_id or d.audience<>audience_name or d.subscription->>'endpoint'<>subscription_data->>'endpoint');
  insert into private.att_push_devices(device_hash,audience,subscription,member_id)
    values(device,audience_name,subscription_data,owner_id)
    on conflict(device_hash) do update set subscription=excluded.subscription;
end $$;
create function public.att_push_remove(device text) returns void
language sql set search_path = '' as $$ delete from private.att_push_devices where device_hash=device $$;

create function public.att_push_bind_visitors(device text, token_hashes text[]) returns void
language plpgsql set search_path = '' as $$
declare enabled_at timestamptz; v uuid;
begin
  select created_at into enabled_at from private.att_push_devices where device_hash=device and audience='visitor' for key share;
  if not found then return; end if;
  for v in select av.id from public.attendance_visitors av join public.attendance_events e on e.id=av.event_id
    where av.visitor_token_hash=any(token_hashes) and av.status in ('pending','approved')
      and e.event_date >= (now() at time zone 'Asia/Tokyo')::date order by av.id for update of av
  loop
    insert into private.att_push_visitors values(v,device) on conflict do nothing;
    -- Auto-confirmation can commit before the application token is returned.
    insert into private.att_push_deliveries(confirmation_id,device_hash)
      select c.id,device from private.att_push_confirmations c
      where c.visitor_id=v and c.confirmed_at >= enabled_at and c.confirmed_at > now()-interval '24 hours'
      on conflict do nothing;
  end loop;
end $$;

create function public.att_push_claim(dispatch_secret text)
returns table(job_id uuid, lease_id uuid, sub jsonb, audience text, event_date date, start_time time, end_time time, venue text, confirmation uuid)
language plpgsql set search_path = '' as $$
begin
  if not exists(select 1 from private.att_push_config where dispatch_key=dispatch_secret) then
    raise exception 'Dispatch not authorized' using errcode='42501';
  end if;
  return query with due as (
    select j.id from private.att_push_deliveries j join private.att_push_confirmations c on c.id=j.confirmation_id
    join public.attendance_events e on e.id=c.event_id
    where j.next_try<=now() and c.confirmed_at>now()-interval '24 hours' and not e.is_hidden
      and (e.event_date+coalesce(e.end_time,'23:59:59'::time)) > (now() at time zone 'Asia/Tokyo')
    order by j.next_try,j.id limit 40 for update of j skip locked
  ), leased as (
    update private.att_push_deliveries j set next_try=now()+interval '2 minutes',lease=gen_random_uuid(),attempts=attempts+1
    from due where j.id=due.id returning j.*
  )
  select j.id,j.lease,d.subscription,d.audience,e.event_date,e.start_time,e.end_time,e.venue,c.id
    from leased j join private.att_push_confirmations c on c.id=j.confirmation_id
    join private.att_push_devices d on d.device_hash=j.device_hash join public.attendance_events e on e.id=c.event_id;
end $$;

create function public.att_push_finish(job uuid, claimed uuid, outcome text) returns void
language plpgsql set search_path = '' as $$
begin
  if outcome='gone' then
    delete from private.att_push_devices d using private.att_push_deliveries j
      where j.id=job and j.lease=claimed and d.device_hash=j.device_hash;
  else
    update private.att_push_deliveries set lease=null,next_try=case when outcome='retry' and attempts<10
      then now()+make_interval(secs=>least(1800,30*(2^least(attempts,6))::int)) end
    where id=job and lease=claimed;
  end if;
end $$;

revoke all on private.att_push_config, private.att_push_devices, private.att_push_visitors, private.att_push_confirmations, private.att_push_deliveries from public,anon,authenticated;
grant usage on schema private to service_role;
grant select,insert,update,delete on private.att_push_devices,private.att_push_visitors,private.att_push_confirmations,private.att_push_deliveries to service_role;
grant select,update on private.att_push_config to service_role;
revoke all on function private.att_push_transition() from public,anon,authenticated;
revoke all on function public.att_push_keys(jsonb),public.att_push_register(text,text,jsonb,uuid),public.att_push_remove(text),public.att_push_bind_visitors(text,text[]),public.att_push_claim(text),public.att_push_finish(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.att_push_keys(jsonb),public.att_push_register(text,text,jsonb,uuid),public.att_push_remove(text),public.att_push_bind_visitors(text,text[]),public.att_push_claim(text),public.att_push_finish(uuid,uuid,text) to service_role;
alter table private.att_push_config enable row level security;
alter table private.att_push_devices enable row level security;
alter table private.att_push_visitors enable row level security;
alter table private.att_push_confirmations enable row level security;
alter table private.att_push_deliveries enable row level security;

select cron.schedule('attendance-push-dispatch','* * * * *',$job$
  select net.http_post(url:='https://ymppbgyjulrkvjtlfval.supabase.co/functions/v1/attendance-push/dispatch',
    headers:=jsonb_build_object('Content-Type','application/json','X-Dispatch-Key',dispatch_key),
    body:='{}'::jsonb,timeout_milliseconds:=50000)
  from private.att_push_config where exists (
    select 1 from private.att_push_deliveries j join private.att_push_confirmations c on c.id=j.confirmation_id
    join public.attendance_events e on e.id=c.event_id where j.next_try<=now() and not e.is_hidden
    and (e.event_date+coalesce(e.end_time,'23:59:59'::time))>(now() at time zone 'Asia/Tokyo')
    and c.confirmed_at>now()-interval '24 hours')
$job$);
select cron.schedule('attendance-push-cleanup','26 18 * * *',$job$
  delete from private.att_push_confirmations where confirmed_at < now()-interval '2 days';
  delete from private.att_push_visitors b using public.attendance_visitors v,public.attendance_events e
    where b.visitor_id=v.id and v.event_id=e.id and e.event_date<(now() at time zone 'Asia/Tokyo')::date;
$job$);
