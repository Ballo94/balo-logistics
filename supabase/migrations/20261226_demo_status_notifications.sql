create extension if not exists pg_net with schema extensions;

create schema if not exists balo_demo;
revoke all on schema balo_demo from public, anon, authenticated;

-- A shipment must be explicitly enrolled with its demonstration destinations.
create table balo_demo.recipients (
  shipment_id bigint primary key references public.shipments(id) on delete cascade,
  whatsapp text check (whatsapp ~ '^\+[1-9][0-9]{7,14}$'),
  email text check (email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  check (whatsapp is not null or email is not null)
);

create table balo_demo.dispatch (
  ticket uuid primary key default gen_random_uuid(),
  notification_id uuid unique not null references public.notification_history(id) on delete cascade,
  claimed_at timestamptz,
  request_id bigint
);

create or replace function balo_demo.queue_status_update() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  target record;
  history_id uuid;
  ticket_id uuid;
  network_id bigint;
  message text := format('BALO Logistics demo: shipment %s is now %s. Track your shipment at https://balo-logistics.vercel.app/track', new.tracking_number, new.shipment_status);
begin
  for target in
    select c.* from balo_demo.recipients r
    cross join lateral (values ('email',r.email),('whatsapp',r.whatsapp)) c(channel,address)
    where r.shipment_id=new.id and c.address is not null
  loop
    insert into public.notification_history
      (shipment_id,channel,event_type,recipient,subject,message,status,source,customer_visible,attempts)
    values (new.id,target.channel,'status_changed',target.address,'BALO demo shipment update',message,'Processing','investor_demo',false,0)
    returning id into history_id;
    insert into balo_demo.dispatch(notification_id) values (history_id) returning ticket into ticket_id;
    select net.http_post(
      url := 'https://sqzmsuzvnwzttrzvnvuc.supabase.co/functions/v1/balo-demo-notify',
      headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer ' ||
        (select decrypted_secret from vault.decrypted_secrets where name='balo_demo_gateway_anon_jwt')),
      body := jsonb_build_object('ticket',ticket_id), timeout_milliseconds := 30000
    ) into network_id;
    update balo_demo.dispatch d set request_id=network_id where d.ticket=ticket_id;
  end loop;
  return new;
end $$;
revoke all on function balo_demo.queue_status_update() from public,anon,authenticated;
create trigger balo_demo_status_changed after update of shipment_status on public.shipments
for each row when (old.shipment_status is distinct from new.shipment_status and nullif(trim(new.shipment_status),'') is not null)
execute function balo_demo.queue_status_update();

-- A ticket is random, single-use, and only goes from the database to the worker.
create function public.claim_balo_demo_ticket(p_ticket uuid) returns table
(id uuid,channel text,recipient text,subject text,message text)
language sql security definer set search_path='' as $$
  with claimed as (
    update balo_demo.dispatch d set claimed_at=now()
    from public.notification_history h, balo_demo.recipients r
    where d.ticket=p_ticket and d.claimed_at is null and h.id=d.notification_id
      and h.status='Processing' and r.shipment_id=h.shipment_id
      and h.recipient=case h.channel when 'email' then r.email when 'whatsapp' then r.whatsapp end
    returning d.notification_id
  )
  update public.notification_history h set attempts=h.attempts+1,updated_at=now()
  from claimed c where h.id=c.notification_id
  returning h.id,h.channel,h.recipient,h.subject,h.message;
$$;
revoke all on function public.claim_balo_demo_ticket(uuid) from public,anon,authenticated;
grant execute on function public.claim_balo_demo_ticket(uuid) to service_role;