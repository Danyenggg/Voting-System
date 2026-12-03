-- =====================================================================
-- Classroom Voting System - complete database setup (Supabase / PostgreSQL)
-- This file is the FINAL STATE of every migration applied so far
-- (Modules 1-3). Run it in the Supabase SQL Editor on a NEW, EMPTY project.
-- After running it, set the teacher invite code ONCE (see the last section).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. EXTENSIONS, SCHEMA AND TYPES
-- ---------------------------------------------------------------------
create extension if not exists pgcrypto with schema extensions;

-- "private" is never exposed through the API: secrets and helper functions live here.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create type public.user_role as enum ('teacher', 'student');
create type public.poll_type as enum ('multiple', 'yes_no');
create type public.poll_status as enum ('draft', 'active', 'closed');
create type public.results_visibility as enum ('during_voting', 'after_voting', 'after_close');

-- ---------------------------------------------------------------------
-- 2. TABLES
-- ---------------------------------------------------------------------
-- Secrets (only hashes). No RLS policy + private schema = unreachable from the API.
create table private.app_secrets (
  key text primary key,
  value_hash text not null,
  updated_at timestamptz not null default now()
);
alter table private.app_secrets enable row level security;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null check (char_length(btrim(full_name)) between 2 and 100),
  email text,
  role public.user_role not null,
  created_at timestamptz not null default now()
);

create table public.classrooms (
  id uuid primary key default gen_random_uuid(),
  teacher_id uuid not null references public.profiles(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 2 and 100),
  description text check (description is null or char_length(description) <= 500),
  code text not null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  constraint classrooms_code_key unique (code),
  constraint classrooms_code_format check (code ~ '^[A-HJ-NP-Z2-9]{6}$')
);

create table public.classroom_members (
  classroom_id uuid not null references public.classrooms(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (classroom_id, student_id)
);

create table public.polls (
  id uuid primary key default gen_random_uuid(),
  classroom_id uuid not null references public.classrooms(id) on delete cascade,
  created_by uuid not null references public.profiles(id) on delete cascade,
  question text not null check (char_length(btrim(question)) between 5 and 500),
  description text check (description is null or char_length(description) <= 1000),
  type public.poll_type not null default 'multiple',
  is_anonymous boolean not null default false,
  results_visibility public.results_visibility not null default 'after_close',
  status public.poll_status not null default 'draft',
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint polls_schedule_valid check (ends_at > starts_at)
);

create table public.poll_options (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid not null references public.polls(id) on delete cascade,
  label text not null check (char_length(btrim(label)) between 1 and 200),
  position int not null check (position >= 0),
  constraint poll_options_position_key unique (poll_id, position),
  constraint poll_options_id_poll_key unique (id, poll_id)
);

-- Aggregate counters: the ONLY thing students and realtime ever read for results.
create table public.poll_vote_counts (
  option_id uuid primary key references public.poll_options(id) on delete cascade,
  poll_id uuid not null references public.polls(id) on delete cascade,
  vote_count int not null default 0 check (vote_count >= 0)
);

-- "This student voted" - never says WHAT they voted for.
-- The primary key is the duplicate-vote guard: one row per student per poll, ever.
create table public.vote_receipts (
  poll_id uuid not null references public.polls(id) on delete cascade,
  student_id uuid not null references public.profiles(id) on delete cascade,
  voted_at timestamptz not null default now(),
  constraint vote_receipts_one_vote_per_student_per_poll primary key (poll_id, student_id)
);

-- "What was voted". student_id is NULL for anonymous polls (enforced by the CHECK).
-- The composite foreign key guarantees the option belongs to the same poll.
create table public.votes (
  id uuid primary key default gen_random_uuid(),
  poll_id uuid not null references public.polls(id) on delete cascade,
  option_id uuid not null,
  student_id uuid references public.profiles(id) on delete cascade,
  is_anonymous boolean not null,
  constraint votes_option_belongs_to_poll
    foreign key (option_id, poll_id) references public.poll_options(id, poll_id) on delete cascade,
  constraint votes_anonymity_consistent
    check ((is_anonymous and student_id is null) or (not is_anonymous and student_id is not null))
);
create unique index votes_one_per_student_per_poll on public.votes (poll_id, student_id) where student_id is not null;

-- Append-only history of important actions.
create table public.audit_logs (
  id bigint generated always as identity primary key,
  actor_id uuid,
  action text not null,
  entity_type text not null,
  entity_id uuid,
  classroom_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index classrooms_teacher_idx on public.classrooms (teacher_id);
create index members_student_idx on public.classroom_members (student_id);
create index polls_classroom_idx on public.polls (classroom_id);
create index polls_status_ends_idx on public.polls (status, ends_at);
create index votes_poll_option_idx on public.votes (poll_id, option_id);
create index receipts_student_idx on public.vote_receipts (student_id);
create index counts_poll_idx on public.poll_vote_counts (poll_id);
create index audit_classroom_idx on public.audit_logs (classroom_id, created_at desc);
create index polls_created_by_idx on public.polls (created_by);
create index votes_option_poll_idx on public.votes (option_id, poll_id);
create index votes_student_idx on public.votes (student_id) where student_id is not null;

alter table public.profiles enable row level security;
alter table public.classrooms enable row level security;
alter table public.classroom_members enable row level security;
alter table public.polls enable row level security;
alter table public.poll_options enable row level security;
alter table public.poll_vote_counts enable row level security;
alter table public.vote_receipts enable row level security;
alter table public.votes enable row level security;
alter table public.audit_logs enable row level security;

-- ---------------------------------------------------------------------
-- 3. HELPER FUNCTIONS (used by RLS policies and RPCs)
-- ---------------------------------------------------------------------
-- Phase is computed from the SERVER clock, so polls close themselves on time.
create function private.poll_phase(p_status public.poll_status, p_starts timestamptz, p_ends timestamptz)
returns text language sql stable set search_path = '' as $$
  select case
    when p_status = 'draft' then 'draft'
    when p_status = 'closed' or clock_timestamp() >= p_ends then 'closed'
    when clock_timestamp() < p_starts then 'scheduled'
    else 'open'
  end
$$;

create function private.is_teacher() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'teacher')
$$;

create function private.is_student() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'student')
$$;

create function private.owns_classroom(p_classroom_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.classrooms where id = p_classroom_id and teacher_id = auth.uid())
$$;

create function private.is_classroom_member(p_classroom_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.classroom_members where classroom_id = p_classroom_id and student_id = auth.uid())
$$;

create function private.owns_poll(p_poll_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.polls p join public.classrooms c on c.id = p.classroom_id
    where p.id = p_poll_id and c.teacher_id = auth.uid())
$$;

create function private.can_see_poll(p_poll_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.polls p join public.classrooms c on c.id = p.classroom_id
    where p.id = p_poll_id and (
      c.teacher_id = auth.uid()
      or (p.status <> 'draft' and exists (
            select 1 from public.classroom_members m
            where m.classroom_id = p.classroom_id and m.student_id = auth.uid()))))
$$;

create function private.teaches_student(p_student_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.classroom_members m join public.classrooms c on c.id = m.classroom_id
    where m.student_id = p_student_id and c.teacher_id = auth.uid())
$$;

create function private.is_my_teacher(p_teacher_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.classroom_members m join public.classrooms c on c.id = m.classroom_id
    where c.teacher_id = p_teacher_id and m.student_id = auth.uid())
$$;

-- Results visibility: teacher always; student depends on the poll's setting.
create function private.can_view_results(p_poll_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.polls p join public.classrooms c on c.id = p.classroom_id
    where p.id = p_poll_id and (
      c.teacher_id = auth.uid()
      or (
        p.status <> 'draft'
        and exists (select 1 from public.classroom_members m
                    where m.classroom_id = p.classroom_id and m.student_id = auth.uid())
        and case p.results_visibility
              when 'during_voting' then true
              when 'after_voting' then
                private.poll_phase(p.status, p.starts_at, p.ends_at) = 'closed'
                or exists (select 1 from public.vote_receipts r
                           where r.poll_id = p.id and r.student_id = auth.uid())
              when 'after_close' then
                private.poll_phase(p.status, p.starts_at, p.ends_at) = 'closed'
            end)))
$$;

-- Used by the receipts policy: in anonymous polls the teacher must not see who has voted.
create function private.poll_is_anonymous(p_poll_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select is_anonymous from public.polls where id = p_poll_id), false)
$$;

create function private.write_audit(p_action text, p_entity_type text, p_entity_id uuid,
                                    p_classroom_id uuid, p_details jsonb default '{}'::jsonb)
returns void language sql security definer set search_path = '' as $$
  insert into public.audit_logs (actor_id, action, entity_type, entity_id, classroom_id, details)
  values (auth.uid(), p_action, p_entity_type, p_entity_id, p_classroom_id, coalesce(p_details, '{}'::jsonb))
$$;

-- ---------------------------------------------------------------------
-- 4. TEACHER INVITE CODE + NEW ACCOUNTS
-- ---------------------------------------------------------------------
create function private.set_teacher_invite_code(p_code text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_code is null or char_length(p_code) < 8 then
    raise exception 'Invite code must be at least 8 characters.';
  end if;
  insert into private.app_secrets (key, value_hash)
  values ('teacher_invite_code', extensions.crypt(p_code, extensions.gen_salt('bf')))
  on conflict (key) do update set value_hash = excluded.value_hash, updated_at = now();
end $$;
revoke all on function private.set_teacher_invite_code(text) from public, anon, authenticated;

-- The role is decided ONLY here, on the server. The browser just requests one.
create function private.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_role public.user_role := 'student';
  v_requested text := lower(coalesce(new.raw_user_meta_data ->> 'requested_role', 'student'));
  v_name text := btrim(coalesce(new.raw_user_meta_data ->> 'full_name', ''));
  v_hash text;
begin
  if char_length(v_name) < 2 then v_name := 'User'; end if;

  if v_requested = 'teacher' then
    select value_hash into v_hash from private.app_secrets where key = 'teacher_invite_code';
    if v_hash is null then
      raise exception 'TEACHER_SIGNUP_DISABLED: teacher registration is not enabled.';
    end if;
    if extensions.crypt(coalesce(new.raw_user_meta_data ->> 'teacher_invite_code', ''), v_hash) <> v_hash then
      raise exception 'INVALID_TEACHER_INVITE_CODE: the teacher invite code is incorrect.';
    end if;
    v_role := 'teacher';
  end if;

  insert into public.profiles (id, full_name, email, role)
  values (new.id, left(v_name, 100), new.email, v_role);

  update auth.users
     set raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) - 'teacher_invite_code' - 'requested_role'
   where id = new.id;
  return new;
end $$;

create trigger on_auth_user_created
after insert on auth.users
for each row execute function private.handle_new_user();

-- The sign-up service re-saves metadata after the trigger above; strip the code on every write.
create function private.strip_invite_code() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.raw_user_meta_data ? 'teacher_invite_code' then
    new.raw_user_meta_data := new.raw_user_meta_data - 'teacher_invite_code';
  end if;
  return new;
end $$;

create trigger strip_invite_code_bu
before update on auth.users
for each row execute function private.strip_invite_code();

-- ---------------------------------------------------------------------
-- 5. CLASSROOM CODES
-- ---------------------------------------------------------------------
create function private.generate_classroom_code() returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';  -- no 0/O/1/I
  result text; i int;
begin
  loop
    result := '';
    for i in 1..6 loop
      result := result || substr(alphabet, 1 + (get_byte(extensions.gen_random_bytes(1), 0) % 32), 1);
    end loop;
    exit when not exists (select 1 from public.classrooms where code = result);
  end loop;
  return result;
end $$;

-- Codes are generated by the server and cannot be edited by clients.
-- Only regenerate_classroom_code() (which sets app.trusted_write) may change one.
create function private.classroom_code_trigger() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.code := private.generate_classroom_code();
  elsif new.teacher_id is distinct from old.teacher_id then
    raise exception 'IMMUTABLE_FIELD: classroom owner cannot be changed.';
  elsif new.code is distinct from old.code
        and coalesce(current_setting('app.trusted_write', true), '') <> 'on' then
    raise exception 'IMMUTABLE_FIELD: classroom code cannot be edited directly.';
  end if;
  return new;
end $$;
create trigger classroom_code_bi before insert or update on public.classrooms
for each row execute function private.classroom_code_trigger();

-- ---------------------------------------------------------------------
-- 6. POLL GUARDS, COUNTERS, IMMUTABILITY
-- ---------------------------------------------------------------------
create function private.guard_poll_update() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_has_votes boolean;
begin
  if new.classroom_id <> old.classroom_id or new.created_by <> old.created_by or new.type <> old.type then
    raise exception 'IMMUTABLE_FIELD: classroom, creator and poll type cannot be changed.';
  end if;

  -- A closed or expired poll can never be reopened or edited (it may only be marked closed).
  if old.status = 'closed' or old.ends_at <= clock_timestamp() then
    if not (new.status = 'closed' and old.status <> 'closed') then
      raise exception 'POLL_ALREADY_CLOSED: a closed or expired poll cannot be modified.';
    end if;
    if (new.question, new.description, new.is_anonymous, new.results_visibility, new.starts_at, new.ends_at)
       is distinct from
       (old.question, old.description, old.is_anonymous, old.results_visibility, old.starts_at, old.ends_at) then
      raise exception 'POLL_ALREADY_CLOSED: a closed or expired poll cannot be modified.';
    end if;
  end if;

  select exists (select 1 from public.vote_receipts where poll_id = old.id) into v_has_votes;
  if v_has_votes and (new.question <> old.question or new.is_anonymous <> old.is_anonymous
                      or new.starts_at <> old.starts_at) then
    raise exception 'POLL_HAS_VOTES: question, anonymity and start time cannot change after votes exist.';
  end if;

  if new.status <> old.status then
    if old.status = 'draft' and new.status = 'active' then
      if (select count(*) from public.poll_options where poll_id = old.id) < 2 then
        raise exception 'POLL_NEEDS_OPTIONS: a poll needs at least 2 options before activation.';
      end if;
      if new.ends_at <= clock_timestamp() then
        raise exception 'POLL_END_IN_PAST: the end time is already in the past.';
      end if;
    elsif new.status = 'closed' then
      new.closed_at := clock_timestamp();
    else
      raise exception 'INVALID_STATUS_TRANSITION: % -> % is not allowed.', old.status, new.status;
    end if;
  elsif old.status = 'active' and new.ends_at is distinct from old.ends_at and new.ends_at <= clock_timestamp() then
    raise exception 'POLL_END_IN_PAST: the end time is already in the past.';
  end if;

  new.updated_at := now();
  return new;
end $$;
create trigger polls_guard_bu before update on public.polls
for each row execute function private.guard_poll_update();

create function private.guard_poll_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.vote_receipts where poll_id = old.id) then
    raise exception 'POLL_HAS_VOTES: a poll with recorded votes cannot be deleted. Close it instead.';
  end if;
  return old;
end $$;
create trigger polls_guard_bd before delete on public.polls
for each row execute function private.guard_poll_delete();

-- Options: editable only while the poll is a draft without votes. Trusted server
-- functions (create_poll) set the transaction-local flag app.trusted_write; clients cannot.
create function private.guard_option_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_poll public.polls; v_pid uuid := coalesce(new.poll_id, old.poll_id);
begin
  if coalesce(current_setting('app.trusted_write', true), '') <> 'on' then
    select * into v_poll from public.polls where id = v_pid;
    if v_poll.type = 'yes_no' then
      raise exception 'YES_NO_OPTIONS_FIXED: Yes/No polls have fixed options.';
    end if;
    if v_poll.status <> 'draft' or exists (select 1 from public.vote_receipts where poll_id = v_pid) then
      raise exception 'POLL_NOT_EDITABLE: options can only be changed while the poll is a draft without votes.';
    end if;
    if tg_op = 'INSERT' and (select count(*) from public.poll_options where poll_id = v_pid) >= 10 then
      raise exception 'TOO_MANY_OPTIONS: a poll can have at most 10 options.';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
create trigger options_guard_biud before insert or update or delete on public.poll_options
for each row execute function private.guard_option_change();

create function private.create_count_row() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.poll_vote_counts (option_id, poll_id) values (new.id, new.poll_id);
  return new;
end $$;
create trigger options_count_ai after insert on public.poll_options
for each row execute function private.create_count_row();

-- Votes, receipts and the audit log can never be updated; the audit log is also append-only.
create function private.block_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'IMMUTABLE_RECORD: % on % is not allowed.', tg_op, tg_table_name;
end $$;
create trigger votes_immutable_bu before update on public.votes
for each row execute function private.block_change();
create trigger receipts_immutable_bu before update on public.vote_receipts
for each row execute function private.block_change();
create trigger audit_append_only_bud before update or delete on public.audit_logs
for each row execute function private.block_change();

-- ---------------------------------------------------------------------
-- 7. AUDIT TRIGGERS
-- ---------------------------------------------------------------------
create function private.audit_poll() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_changed text[];
begin
  if tg_op = 'INSERT' then
    perform private.write_audit('poll_created', 'poll', new.id, new.classroom_id,
      jsonb_build_object('question', new.question, 'type', new.type, 'anonymous', new.is_anonymous,
                         'starts_at', new.starts_at, 'ends_at', new.ends_at));
  elsif tg_op = 'UPDATE' then
    if new.status <> old.status then
      perform private.write_audit(case new.status when 'active' then 'poll_activated' else 'poll_closed' end,
        'poll', new.id, new.classroom_id, jsonb_build_object('from', old.status, 'to', new.status));
    end if;
    v_changed := array_remove(array[
      case when new.question is distinct from old.question then 'question' end,
      case when new.description is distinct from old.description then 'description' end,
      case when new.is_anonymous is distinct from old.is_anonymous then 'is_anonymous' end,
      case when new.results_visibility is distinct from old.results_visibility then 'results_visibility' end,
      case when new.starts_at is distinct from old.starts_at then 'starts_at' end,
      case when new.ends_at is distinct from old.ends_at then 'ends_at' end], null);
    if array_length(v_changed, 1) > 0 then
      perform private.write_audit('poll_updated', 'poll', new.id, new.classroom_id,
                                  jsonb_build_object('changed_fields', v_changed));
    end if;
  elsif tg_op = 'DELETE' then
    perform private.write_audit('poll_deleted', 'poll', old.id, old.classroom_id,
                                jsonb_build_object('question', old.question));
    return old;
  end if;
  return new;
end $$;
create trigger polls_audit_aiud after insert or update or delete on public.polls
for each row execute function private.audit_poll();

create function private.audit_classroom() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform private.write_audit('classroom_created', 'classroom', new.id, new.id,
                              jsonb_build_object('name', new.name));
  return new;
end $$;
create trigger classrooms_audit_ai after insert on public.classrooms
for each row execute function private.audit_classroom();

create function private.audit_member() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform private.write_audit('student_joined', 'classroom', new.classroom_id, new.classroom_id,
                                jsonb_build_object('student_id', new.student_id));
    return new;
  else
    perform private.write_audit('student_removed', 'classroom', old.classroom_id, old.classroom_id,
                                jsonb_build_object('student_id', old.student_id));
    return old;
  end if;
end $$;
create trigger members_audit_aid after insert or delete on public.classroom_members
for each row execute function private.audit_member();

-- ---------------------------------------------------------------------
-- 8. PERMISSIONS (default-deny) AND ROW LEVEL SECURITY POLICIES
-- ---------------------------------------------------------------------
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated, public;

revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
revoke all on all functions in schema private from public, anon, authenticated;

grant usage on schema private to authenticated;
grant execute on function
  private.poll_phase(public.poll_status, timestamptz, timestamptz),
  private.is_teacher(), private.is_student(),
  private.owns_classroom(uuid), private.is_classroom_member(uuid),
  private.owns_poll(uuid), private.can_see_poll(uuid),
  private.teaches_student(uuid), private.is_my_teacher(uuid),
  private.can_view_results(uuid), private.poll_is_anonymous(uuid)
to authenticated;

grant select on public.profiles to authenticated;
grant update (full_name) on public.profiles to authenticated;

grant select, delete on public.classrooms to authenticated;
grant insert (teacher_id, name, description) on public.classrooms to authenticated;
grant update (name, description, is_active) on public.classrooms to authenticated;

grant select, delete on public.classroom_members to authenticated;

grant select, delete on public.polls to authenticated;
grant update (question, description, is_anonymous, results_visibility, status, starts_at, ends_at)
  on public.polls to authenticated;

grant select, delete on public.poll_options to authenticated;
grant insert (poll_id, label, position) on public.poll_options to authenticated;
grant update (label, position) on public.poll_options to authenticated;

grant select on public.poll_vote_counts to authenticated;
grant select on public.vote_receipts to authenticated;
grant select on public.votes to authenticated;
grant select on public.audit_logs to authenticated;

create policy profiles_select on public.profiles for select to authenticated
  using (id = (select auth.uid()) or private.teaches_student(id) or private.is_my_teacher(id));
create policy profiles_update_own on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy classrooms_select on public.classrooms for select to authenticated
  using (teacher_id = (select auth.uid()) or private.is_classroom_member(id));
create policy classrooms_insert on public.classrooms for insert to authenticated
  with check (private.is_teacher() and teacher_id = (select auth.uid()));
create policy classrooms_update on public.classrooms for update to authenticated
  using (teacher_id = (select auth.uid())) with check (teacher_id = (select auth.uid()));
create policy classrooms_delete on public.classrooms for delete to authenticated
  using (teacher_id = (select auth.uid()));

create policy members_select on public.classroom_members for select to authenticated
  using (student_id = (select auth.uid()) or private.owns_classroom(classroom_id));
create policy members_delete on public.classroom_members for delete to authenticated
  using (private.owns_classroom(classroom_id));

create policy polls_select on public.polls for select to authenticated
  using (private.can_see_poll(id));
create policy polls_update on public.polls for update to authenticated
  using (private.owns_poll(id)) with check (private.owns_poll(id));
create policy polls_delete on public.polls for delete to authenticated
  using (private.owns_poll(id));

create policy options_select on public.poll_options for select to authenticated
  using (private.can_see_poll(poll_id));
create policy options_insert on public.poll_options for insert to authenticated
  with check (private.owns_poll(poll_id));
create policy options_update on public.poll_options for update to authenticated
  using (private.owns_poll(poll_id)) with check (private.owns_poll(poll_id));
create policy options_delete on public.poll_options for delete to authenticated
  using (private.owns_poll(poll_id));

create policy counts_select on public.poll_vote_counts for select to authenticated
  using (private.can_view_results(poll_id));

-- A student always sees their own receipt. A teacher sees receipts (who voted, when) only for
-- NAMED polls: in anonymous polls that list, combined with live counts, would reveal each answer.
create policy receipts_select on public.vote_receipts for select to authenticated
  using (
    student_id = (select auth.uid())
    or (private.owns_poll(poll_id) and not private.poll_is_anonymous(poll_id))
  );

-- Anonymous votes are never readable through the API by anyone.
create policy votes_select_named_only on public.votes for select to authenticated
  using (not is_anonymous and (student_id = (select auth.uid()) or private.owns_poll(poll_id)));

create policy audit_select on public.audit_logs for select to authenticated
  using (classroom_id is not null and private.owns_classroom(classroom_id));

-- ---------------------------------------------------------------------
-- 9. FUNCTIONS THE APP CALLS (RPC) - all rules enforced server-side
-- ---------------------------------------------------------------------
create function public.server_now() returns timestamptz
language sql volatile set search_path = '' as $$ select clock_timestamp() $$;

create view public.polls_live with (security_invoker = true) as
  select p.*, private.poll_phase(p.status, p.starts_at, p.ends_at) as phase
  from public.polls p;

create function public.join_classroom(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_class public.classrooms; v_inserted int;
begin
  if v_uid is null then raise exception 'NOT_AUTHENTICATED: please sign in.'; end if;
  if not private.is_student() then raise exception 'FORBIDDEN: only students can join classrooms.'; end if;
  select * into v_class from public.classrooms
   where code = upper(btrim(coalesce(p_code, ''))) and is_active;
  if not found then
    raise exception 'INVALID_CLASSROOM_CODE: no active classroom matches that code.';
  end if;
  insert into public.classroom_members (classroom_id, student_id)
  values (v_class.id, v_uid) on conflict do nothing;
  get diagnostics v_inserted = row_count;
  return jsonb_build_object('classroom_id', v_class.id, 'name', v_class.name, 'already_member', v_inserted = 0);
end $$;

create function public.regenerate_classroom_code(p_classroom_id uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare v_code text;
begin
  if not private.is_teacher() or not private.owns_classroom(p_classroom_id) then
    raise exception 'FORBIDDEN: only the classroom owner can change its code.';
  end if;
  perform set_config('app.trusted_write', 'on', true);
  update public.classrooms set code = private.generate_classroom_code()
   where id = p_classroom_id returning code into v_code;
  perform set_config('app.trusted_write', 'off', true);
  perform private.write_audit('classroom_code_regenerated', 'classroom', p_classroom_id, p_classroom_id, '{}'::jsonb);
  return v_code;
end $$;

create function public.create_poll(
  p_classroom_id uuid, p_question text, p_description text, p_type public.poll_type,
  p_is_anonymous boolean, p_results_visibility public.results_visibility,
  p_starts_at timestamptz, p_ends_at timestamptz, p_options text[] default '{}'
) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_id uuid; v_labels text[]; i int;
begin
  if v_uid is null then raise exception 'NOT_AUTHENTICATED: please sign in.'; end if;
  if not private.is_teacher() then raise exception 'FORBIDDEN: only teachers can create polls.'; end if;
  if not private.owns_classroom(p_classroom_id) then
    raise exception 'FORBIDDEN: you do not own this classroom.';
  end if;
  if p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at then
    raise exception 'INVALID_SCHEDULE: the end time must be after the start time.';
  end if;
  if p_ends_at <= clock_timestamp() then
    raise exception 'INVALID_SCHEDULE: the end time must be in the future.';
  end if;

  if p_type = 'yes_no' then
    v_labels := array['Yes', 'No'];
  else
    select coalesce(array_agg(btrim(x) order by ord), '{}') into v_labels
      from unnest(coalesce(p_options, '{}')) with ordinality as t(x, ord) where btrim(x) <> '';
    if coalesce(array_length(v_labels, 1), 0) not between 2 and 10 then
      raise exception 'INVALID_OPTIONS: a multiple-choice poll needs 2 to 10 options.';
    end if;
    if (select count(distinct lower(x)) from unnest(v_labels) x) <> array_length(v_labels, 1) then
      raise exception 'INVALID_OPTIONS: options must be different from each other.';
    end if;
  end if;

  insert into public.polls (classroom_id, created_by, question, description, type, is_anonymous,
                            results_visibility, status, starts_at, ends_at)
  values (p_classroom_id, v_uid, p_question, p_description, p_type, coalesce(p_is_anonymous, false),
          coalesce(p_results_visibility, 'after_close'), 'draft', p_starts_at, p_ends_at)
  returning id into v_id;

  perform set_config('app.trusted_write', 'on', true);
  for i in 1..array_length(v_labels, 1) loop
    insert into public.poll_options (poll_id, label, position) values (v_id, v_labels[i], i - 1);
  end loop;
  perform set_config('app.trusted_write', 'off', true);
  return v_id;
end $$;

-- THE voting function: every rule is checked here, inside one transaction.
create function public.cast_vote(p_poll_id uuid, p_option_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_poll public.polls; v_phase text;
begin
  if v_uid is null then raise exception 'NOT_AUTHENTICATED: please sign in to vote.'; end if;
  if not private.is_student() then raise exception 'FORBIDDEN: only students can vote.'; end if;

  select * into v_poll from public.polls where id = p_poll_id for share;
  if not found or v_poll.status = 'draft' or not exists (
       select 1 from public.classroom_members
        where classroom_id = v_poll.classroom_id and student_id = v_uid) then
    raise exception 'POLL_NOT_FOUND: this poll does not exist or you are not in its classroom.';
  end if;

  v_phase := private.poll_phase(v_poll.status, v_poll.starts_at, v_poll.ends_at);
  if v_phase = 'scheduled' then
    raise exception 'POLL_NOT_STARTED: voting for this poll has not opened yet.';
  elsif v_phase = 'closed' then
    raise exception 'POLL_CLOSED: voting for this poll has ended.';
  end if;

  if not exists (select 1 from public.poll_options where id = p_option_id and poll_id = p_poll_id) then
    raise exception 'INVALID_OPTION: that answer does not belong to this poll.';
  end if;

  begin
    insert into public.vote_receipts (poll_id, student_id) values (p_poll_id, v_uid);
  exception when unique_violation then
    raise exception 'ALREADY_VOTED: you have already voted in this poll.';
  end;

  insert into public.votes (poll_id, option_id, student_id, is_anonymous)
  values (p_poll_id, p_option_id, case when v_poll.is_anonymous then null else v_uid end, v_poll.is_anonymous);

  update public.poll_vote_counts set vote_count = vote_count + 1 where option_id = p_option_id;

  insert into public.audit_logs (actor_id, action, entity_type, entity_id, classroom_id, details)
  values (case when v_poll.is_anonymous then null else v_uid end,
          'vote_cast', 'poll', p_poll_id, v_poll.classroom_id,
          jsonb_build_object('anonymous', v_poll.is_anonymous));

  return jsonb_build_object('success', true, 'poll_id', p_poll_id);
end $$;

-- Controlled, audited corrections (reason required, always logged).
create function public.admin_void_vote(p_poll_id uuid, p_student_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_poll public.polls; v_option uuid;
begin
  if not private.is_teacher() or not private.owns_poll(p_poll_id) then
    raise exception 'FORBIDDEN: only the poll owner can correct votes.';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) < 10 then
    raise exception 'REASON_REQUIRED: give a reason of at least 10 characters.';
  end if;
  select * into v_poll from public.polls where id = p_poll_id for update;
  if v_poll.is_anonymous then
    raise exception 'ANONYMOUS_POLL: votes in anonymous polls cannot be identified, so only a full reset is possible.';
  end if;
  select option_id into v_option from public.votes
   where poll_id = p_poll_id and student_id = p_student_id for update;
  if v_option is null then raise exception 'VOTE_NOT_FOUND: that student has no vote in this poll.'; end if;

  delete from public.votes where poll_id = p_poll_id and student_id = p_student_id;
  delete from public.vote_receipts where poll_id = p_poll_id and student_id = p_student_id;
  update public.poll_vote_counts set vote_count = vote_count - 1 where option_id = v_option;

  perform private.write_audit('vote_voided', 'poll', p_poll_id, v_poll.classroom_id,
    jsonb_build_object('student_id', p_student_id, 'option_id', v_option, 'reason', btrim(p_reason)));
  return jsonb_build_object('success', true);
end $$;

create function public.admin_reset_poll_votes(p_poll_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_poll public.polls; v_removed int;
begin
  if not private.is_teacher() or not private.owns_poll(p_poll_id) then
    raise exception 'FORBIDDEN: only the poll owner can reset votes.';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) < 10 then
    raise exception 'REASON_REQUIRED: give a reason of at least 10 characters.';
  end if;
  select * into v_poll from public.polls where id = p_poll_id for update;
  select count(*) into v_removed from public.vote_receipts where poll_id = p_poll_id;

  delete from public.votes where poll_id = p_poll_id;
  delete from public.vote_receipts where poll_id = p_poll_id;
  update public.poll_vote_counts set vote_count = 0 where poll_id = p_poll_id;

  perform private.write_audit('poll_votes_reset', 'poll', p_poll_id, v_poll.classroom_id,
    jsonb_build_object('votes_removed', v_removed, 'reason', btrim(p_reason)));
  return jsonb_build_object('success', true, 'votes_removed', v_removed);
end $$;

-- Consistency checker: counters must equal the real votes (returns no rows when healthy).
create function private.verify_counts() returns table (poll_id uuid, option_id uuid, counter int, actual bigint)
language sql stable security definer set search_path = '' as $$
  select c.poll_id, c.option_id, c.vote_count,
         (select count(*) from public.votes v where v.option_id = c.option_id)
    from public.poll_vote_counts c
   where c.vote_count <> (select count(*) from public.votes v where v.option_id = c.option_id)
$$;
revoke all on function private.verify_counts() from public, anon, authenticated;

-- Only signed-in users may call the RPCs.
revoke all on function public.server_now() from public, anon;
revoke all on function public.join_classroom(text) from public, anon;
revoke all on function public.regenerate_classroom_code(uuid) from public, anon;
revoke all on function public.create_poll(uuid, text, text, public.poll_type, boolean, public.results_visibility, timestamptz, timestamptz, text[]) from public, anon;
revoke all on function public.cast_vote(uuid, uuid) from public, anon;
revoke all on function public.admin_void_vote(uuid, uuid, text) from public, anon;
revoke all on function public.admin_reset_poll_votes(uuid, text) from public, anon;
grant execute on function public.server_now() to authenticated;
grant execute on function public.join_classroom(text) to authenticated;
grant execute on function public.regenerate_classroom_code(uuid) to authenticated;
grant execute on function public.create_poll(uuid, text, text, public.poll_type, boolean, public.results_visibility, timestamptz, timestamptz, text[]) to authenticated;
grant execute on function public.cast_vote(uuid, uuid) to authenticated;
grant execute on function public.admin_void_vote(uuid, uuid, text) to authenticated;
grant execute on function public.admin_reset_poll_votes(uuid, text) to authenticated;
grant select on public.polls_live to authenticated;

-- Realtime (RLS still applies to every subscriber)
alter publication supabase_realtime add table public.poll_vote_counts;
alter publication supabase_realtime add table public.polls;

-- ---------------------------------------------------------------------
-- 9b. MODULE 4: EDITING POLLS AND AUTOMATIC CLOSING
-- ---------------------------------------------------------------------
-- Edit a poll. Drafts can change everything (including options); once activated, the guard
-- trigger on `polls` restricts what may change (and locks more after the first vote).
create function public.update_poll(
  p_poll_id uuid, p_question text, p_description text, p_is_anonymous boolean,
  p_results_visibility public.results_visibility, p_starts_at timestamptz, p_ends_at timestamptz,
  p_options text[] default null
) returns void language plpgsql security definer set search_path = '' as $$
declare v_poll public.polls; v_labels text[]; i int;
begin
  if auth.uid() is null then raise exception 'NOT_AUTHENTICATED: please sign in.'; end if;
  if not private.is_teacher() or not private.owns_poll(p_poll_id) then
    raise exception 'FORBIDDEN: only the poll owner can edit it.';
  end if;
  select * into v_poll from public.polls where id = p_poll_id for update;

  if p_starts_at is null or p_ends_at is null or p_ends_at <= p_starts_at then
    raise exception 'INVALID_SCHEDULE: the end time must be after the start time.';
  end if;
  if p_ends_at <= clock_timestamp() then
    raise exception 'INVALID_SCHEDULE: the end time must be in the future.';
  end if;

  if p_options is not null and v_poll.type = 'multiple' then
    if v_poll.status <> 'draft' then
      raise exception 'POLL_NOT_EDITABLE: options can only be changed while the poll is a draft.';
    end if;
    select coalesce(array_agg(btrim(x) order by ord), '{}') into v_labels
      from unnest(p_options) with ordinality as t(x, ord) where btrim(x) <> '';
    if coalesce(array_length(v_labels, 1), 0) not between 2 and 10 then
      raise exception 'INVALID_OPTIONS: a multiple-choice poll needs 2 to 10 options.';
    end if;
    if (select count(distinct lower(x)) from unnest(v_labels) x) <> array_length(v_labels, 1) then
      raise exception 'INVALID_OPTIONS: options must be different from each other.';
    end if;
  end if;

  update public.polls
     set question = p_question, description = p_description,
         is_anonymous = coalesce(p_is_anonymous, v_poll.is_anonymous),
         results_visibility = coalesce(p_results_visibility, v_poll.results_visibility),
         starts_at = p_starts_at, ends_at = p_ends_at
   where id = p_poll_id;   -- the guard trigger enforces every lifecycle rule here

  if v_labels is not null then
    perform set_config('app.trusted_write', 'on', true);
    delete from public.poll_options where poll_id = p_poll_id;
    for i in 1..array_length(v_labels, 1) loop
      insert into public.poll_options (poll_id, label, position) values (p_poll_id, v_labels[i], i - 1);
    end loop;
    perform set_config('app.trusted_write', 'off', true);
    perform private.write_audit('poll_options_replaced', 'poll', p_poll_id, v_poll.classroom_id,
                                jsonb_build_object('option_count', array_length(v_labels, 1)));
  end if;
end $$;

revoke all on function public.update_poll(uuid, text, text, boolean, public.results_visibility, timestamptz, timestamptz, text[]) from public, anon;
grant execute on function public.update_poll(uuid, text, text, boolean, public.results_visibility, timestamptz, timestamptz, text[]) to authenticated;

-- Marks polls whose end time has passed as closed so the audit log records it.
-- (Voting is already blocked at the exact end time, because the phase comes from the clock.)
create function private.close_expired_polls() returns int
language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update public.polls set status = 'closed' where status = 'active' and ends_at <= clock_timestamp();
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function private.close_expired_polls() from public, anon, authenticated;

-- Run it every minute (Supabase pg_cron)
create extension if not exists pg_cron with schema pg_catalog;
select cron.schedule('close-expired-polls', '* * * * *', $$select private.close_expired_polls()$$);

-- ---------------------------------------------------------------------
-- 9c. MODULE 6: STUDENTS CAN CHANGE THEIR OWN VOTE (named polls, until the poll closes)
-- ---------------------------------------------------------------------
-- Still exactly one vote per student: the receipt row stays, the old vote row is replaced,
-- counters move from the old answer to the new one, and the change is written to the audit log.
-- Anonymous votes cannot be changed because nobody can tell which vote belongs to whom.
create function public.change_vote(p_poll_id uuid, p_option_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_poll public.polls; v_phase text; v_old uuid;
begin
  if v_uid is null then raise exception 'NOT_AUTHENTICATED: please sign in.'; end if;
  if not private.is_student() then raise exception 'FORBIDDEN: only students can vote.'; end if;

  select * into v_poll from public.polls where id = p_poll_id for share;
  if not found or v_poll.status = 'draft' or not exists (
       select 1 from public.classroom_members
        where classroom_id = v_poll.classroom_id and student_id = v_uid) then
    raise exception 'POLL_NOT_FOUND: this poll does not exist or you are not in its classroom.';
  end if;

  v_phase := private.poll_phase(v_poll.status, v_poll.starts_at, v_poll.ends_at);
  if v_phase = 'scheduled' then
    raise exception 'POLL_NOT_STARTED: voting for this poll has not opened yet.';
  elsif v_phase = 'closed' then
    raise exception 'POLL_CLOSED: voting for this poll has ended, so votes can no longer be changed.';
  end if;

  if v_poll.is_anonymous then
    raise exception 'ANONYMOUS_FINAL: votes in anonymous polls are final and cannot be changed.';
  end if;
  if not exists (select 1 from public.poll_options where id = p_option_id and poll_id = p_poll_id) then
    raise exception 'INVALID_OPTION: that answer does not belong to this poll.';
  end if;

  select option_id into v_old from public.votes
   where poll_id = p_poll_id and student_id = v_uid for update;
  if v_old is null then
    raise exception 'NOT_VOTED: you have not voted in this poll yet.';
  end if;
  if v_old = p_option_id then
    raise exception 'SAME_OPTION: that is already your vote.';
  end if;

  delete from public.votes where poll_id = p_poll_id and student_id = v_uid;
  insert into public.votes (poll_id, option_id, student_id, is_anonymous)
  values (p_poll_id, p_option_id, v_uid, false);

  update public.poll_vote_counts set vote_count = vote_count - 1 where option_id = v_old;
  update public.poll_vote_counts set vote_count = vote_count + 1 where option_id = p_option_id;

  insert into public.audit_logs (actor_id, action, entity_type, entity_id, classroom_id, details)
  values (v_uid, 'vote_changed', 'poll', p_poll_id, v_poll.classroom_id,
          jsonb_build_object('from_option', v_old, 'to_option', p_option_id));

  return jsonb_build_object('success', true, 'poll_id', p_poll_id);
end $$;

revoke all on function public.change_vote(uuid, uuid) from public, anon;
grant execute on function public.change_vote(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 10. LAST STEP (run separately, with YOUR OWN secret code, min. 8 characters)
-- ---------------------------------------------------------------------
-- select private.set_teacher_invite_code('YOUR-SECRET-CODE');
