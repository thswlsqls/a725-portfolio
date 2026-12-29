-- 이 저장소의 시험을 위해 줄인 스키마다. 칸 이름과 행 단위 보안 정책은 원본을 따르고,
-- 한도 계산(lease_budget)은 "하루 상한 - 아직 풀지 않은 예약"으로 단순하게 줄였다.
create role core_api login password 'test';
create role job_worker login password 'test';
create schema job;
create schema billing;
create schema session;

create table job.job_kind (
  kind            text primary key,
  ai              boolean not null,
  counts_fair_use boolean not null default false
);
create table job.job_plan (
  kind         text not null references job.job_kind (kind),
  version      int  not null,
  step         int  not null,
  executor     text not null check (executor in ('agent', 'job', 'human')),
  handler      text not null,
  max_attempts int  not null default 3,
  primary key (kind, version, step)
);
create table job.job (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null,
  request_id      uuid,
  profile_id      text,
  kind            text not null references job.job_kind (kind),
  plan_version    int not null default 1,
  platform_failed boolean not null default false,
  state           text not null default 'queued',
  step            int not null default 1,
  attempt         int not null default 0,
  lease_owner     text,
  lease_until     timestamptz,
  created_at      timestamptz not null default clock_timestamp()
);
create table session.event (job_id uuid not null, kind text not null, body jsonb not null default '{}');
create table billing.org_cap_state (
  org_id             uuid primary key,
  daily_capped_until timestamptz,
  monthly_capped     boolean not null default false
);
create table billing.usage_limit (org_id uuid primary key, daily_cap_usd numeric not null);
create table billing.reservation (
  job_id     uuid not null,
  step       int not null,
  attempt    int not null,
  org_id     uuid not null,
  amount     numeric not null check (amount > 0),
  settled_at timestamptz,
  primary key (job_id, step, attempt)
);

-- 단계가 오르면 시도 번호를 0으로 되돌린다.
create function job.reset_attempt() returns trigger language plpgsql as $$
begin
  if new.step > old.step then new.attempt := 0; end if;
  return new;
end $$;
create trigger reset_attempt before update on job.job for each row execute function job.reset_attempt();

create function billing.lease_budget(p_job uuid, p_attempt int) returns numeric
language plpgsql security definer set search_path = pg_catalog as $$
declare
  j job.job;
  room numeric;
begin
  select * into j from job.job where id = p_job;
  -- 같은 조직의 예약끼리 줄을 세운다. 두 작업자가 남은 한도를 함께 보고 둘 다 가져가는 일을 막는다.
  select daily_cap_usd into room from billing.usage_limit where org_id = j.org_id for update;
  room := coalesce(room, 0) - (select coalesce(sum(amount), 0) from billing.reservation
                               where org_id = j.org_id and settled_at is null);
  if room <= 0 then return 0; end if;
  insert into billing.reservation (job_id, step, attempt, org_id, amount)
  values (p_job, j.step, p_attempt, j.org_id, room);
  return room;
end $$;

create function billing.settle_lease(p_job uuid, p_attempt int) returns numeric
language sql security definer set search_path = pg_catalog as $$
  with settled as (
    update billing.reservation r set settled_at = now()
    from job.job j
    where j.id = p_job and r.job_id = j.id and r.step = j.step and r.attempt = p_attempt and r.settled_at is null
    returning r.amount)
  select coalesce(sum(amount), 0) from settled
$$;

grant usage on schema job, billing, session to core_api, job_worker;
grant select on job.job, job.job_plan, job.job_kind, session.event, billing.org_cap_state to core_api, job_worker;
grant update (state, step, attempt, lease_owner, lease_until) on job.job to job_worker;
grant update on job.job to core_api;

-- 조직 문맥(app.org_id)이나 임대용 문맥(app.cross_org)이 없으면 작업 행이 보이지 않는다.
alter table job.job enable row level security;
alter table job.job force row level security;
create policy org_scope on job.job as restrictive to core_api, job_worker
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid
         or current_setting('app.cross_org', true) = 'on')
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid
              or current_setting('app.cross_org', true) = 'on');
create policy core_rw on job.job to core_api using (true) with check (true);
create policy job_rw on job.job to job_worker using (true) with check (true);
