-- 山海在线文献库 · Supabase 初始化脚本
-- 在 Supabase Dashboard → SQL Editor 中整段执行一次。

begin;

-- ========== 基础表 ==========

create table if not exists public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  invite_code text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.workspace_members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member',
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table if not exists public.papers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  source_id text,
  title_zh text,
  title_en text,
  year text,
  journal text,
  journal_abbr text,
  authors jsonb not null default '[]'::jsonb,
  tags jsonb not null default '[]'::jsonb,
  category text not null default '待核实',
  doi text,
  arxiv_id text,
  volume text,
  issue text,
  article_number text,
  pages text,
  abstract_zh text,
  publication_status text,
  evidence text,
  added timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  created_by uuid default auth.uid(),
  unique (workspace_id, source_id)
);

create table if not exists public.paper_docs (
  id uuid primary key default gen_random_uuid(),
  paper_id uuid not null references public.papers(id) on delete cascade,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  storage_path text not null unique,
  file_name text not null,
  role text not null default 'main',
  sha256 text,
  size_bytes bigint,
  created_at timestamptz not null default now()
);

create index if not exists papers_workspace_added_idx on public.papers (workspace_id, added desc);
create index if not exists papers_workspace_category_idx on public.papers (workspace_id, category);
create index if not exists paper_docs_workspace_sha_idx on public.paper_docs (workspace_id, sha256);

create table if not exists public.app_settings (
  key text primary key,
  value text not null
);

-- ========== 更新时间 ==========

create or replace function public.touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists papers_touch_updated_at on public.papers;
create trigger papers_touch_updated_at
before update on public.papers
for each row execute function public.touch_updated_at();

-- ========== 权限辅助函数 ==========

create or replace function public.is_workspace_member(ws uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.workspace_members
    where workspace_id = ws and user_id = auth.uid()
  );
$$;

create or replace function public.storage_workspace_id(object_name text)
returns uuid
language plpgsql
stable
as $$
begin
  return ((storage.foldername(object_name))[1])::uuid;
exception when others then
  return null;
end;
$$;

-- ========== 邀请码加入 / 管理端建库 ==========

create or replace function public.join_workspace(p_code text)
returns table (id uuid, name text, invite_code text, role text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ws public.workspaces;
  v_role text;
begin
  if auth.uid() is null then
    raise exception '请先完成登录';
  end if;
  select w.* into v_ws from public.workspaces w where w.invite_code = upper(trim(p_code));
  if v_ws.id is null then
    raise exception '邀请码无效';
  end if;
  v_role := case
    when exists (select 1 from public.workspace_members where workspace_id = v_ws.id) then 'member'
    else 'owner'
  end;
  insert into public.workspace_members (workspace_id, user_id, role)
  values (v_ws.id, auth.uid(), v_role)
  on conflict do nothing;
  return query select v_ws.id, v_ws.name, v_ws.invite_code, v_role;
end;
$$;

create or replace function public.create_workspace(p_name text, p_admin_code text)
returns table (id uuid, name text, invite_code text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ws public.workspaces;
  v_code text;
  v_try int;
begin
  if not exists (
    select 1 from public.app_settings
    where key = 'admin_code' and value = p_admin_code
  ) then
    raise exception '管理口令错误';
  end if;
  if length(trim(p_name)) = 0 then
    raise exception '库名称不能为空';
  end if;
  for v_try in 1..5 loop
    select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', floor(random() * 31)::int + 1, 1), '')
      into v_code
      from generate_series(1, 6);
    begin
      insert into public.workspaces (name, invite_code)
      values (trim(p_name), v_code)
      returning * into v_ws;
      exit;
    exception when unique_violation then
      if v_try = 5 then raise; end if;
    end;
  end loop;
  if auth.uid() is not null then
    insert into public.workspace_members (workspace_id, user_id, role)
    values (v_ws.id, auth.uid(), 'owner')
    on conflict do nothing;
  end if;
  return query select v_ws.id, v_ws.name, v_ws.invite_code;
end;
$$;

create or replace function public.create_workspace_for_owner(p_name text)
returns table (id uuid, name text, invite_code text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_ws public.workspaces;
  v_code text;
  v_try int;
begin
  if auth.uid() is null then
    raise exception '请先完成登录';
  end if;
  if not exists (
    select 1 from public.workspace_members
    where user_id = auth.uid() and role = 'owner'
  ) then
    raise exception '只有管理员可以创建文献库';
  end if;
  if length(trim(p_name)) = 0 then
    raise exception '库名称不能为空';
  end if;
  for v_try in 1..5 loop
    select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', floor(random() * 31)::int + 1, 1), '')
      into v_code
      from generate_series(1, 6);
    begin
      insert into public.workspaces (name, invite_code)
      values (trim(p_name), v_code)
      returning * into v_ws;
      exit;
    exception when unique_violation then
      if v_try = 5 then raise; end if;
    end;
  end loop;
  insert into public.workspace_members (workspace_id, user_id, role)
  values (v_ws.id, auth.uid(), 'owner')
  on conflict do nothing;
  return query select v_ws.id, v_ws.name, v_ws.invite_code;
end;
$$;

create or replace function public.rotate_invite_code(p_workspace_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_code text;
  v_try int;
begin
  if auth.uid() is null then
    raise exception '请先完成登录';
  end if;
  if not exists (
    select 1 from public.workspace_members
    where workspace_id = p_workspace_id and user_id = auth.uid() and role = 'owner'
  ) then
    raise exception '只有管理员可以更换邀请码';
  end if;
  for v_try in 1..5 loop
    select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', floor(random() * 31)::int + 1, 1), '')
      into v_code
      from generate_series(1, 6);
    begin
      update public.workspaces set invite_code = v_code where id = p_workspace_id;
      exit;
    exception when unique_violation then
      if v_try = 5 then raise; end if;
    end;
  end loop;
  return v_code;
end;
$$;

-- ========== 行级权限 ==========

alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.papers enable row level security;
alter table public.paper_docs enable row level security;
alter table public.app_settings enable row level security;

drop policy if exists workspaces_select on public.workspaces;
create policy workspaces_select on public.workspaces
for select to authenticated
using (exists (
  select 1 from public.workspace_members m
  where m.workspace_id = workspaces.id and m.user_id = auth.uid()
));

drop policy if exists workspace_members_select on public.workspace_members;
create policy workspace_members_select on public.workspace_members
for select to authenticated
using (user_id = auth.uid());

drop policy if exists papers_select on public.papers;
create policy papers_select on public.papers
for select to authenticated
using (public.is_workspace_member(workspace_id));

drop policy if exists papers_insert on public.papers;
create policy papers_insert on public.papers
for insert to authenticated
with check (public.is_workspace_member(workspace_id));

drop policy if exists papers_update on public.papers;
create policy papers_update on public.papers
for update to authenticated
using (public.is_workspace_member(workspace_id))
with check (public.is_workspace_member(workspace_id));

drop policy if exists papers_delete on public.papers;
create policy papers_delete on public.papers
for delete to authenticated
using (public.is_workspace_member(workspace_id));

drop policy if exists paper_docs_select on public.paper_docs;
create policy paper_docs_select on public.paper_docs
for select to authenticated
using (public.is_workspace_member(workspace_id));

drop policy if exists paper_docs_insert on public.paper_docs;
create policy paper_docs_insert on public.paper_docs
for insert to authenticated
with check (public.is_workspace_member(workspace_id));

drop policy if exists paper_docs_delete on public.paper_docs;
create policy paper_docs_delete on public.paper_docs
for delete to authenticated
using (public.is_workspace_member(workspace_id));

-- ========== 授权 ==========

grant usage on schema public to anon, authenticated;
grant select on public.workspaces to authenticated;
grant select on public.workspace_members to authenticated;
grant select, insert, update, delete on public.papers to authenticated;
grant select, insert, update, delete on public.paper_docs to authenticated;

-- 服务端导入脚本使用
grant usage on schema public to service_role;
grant select on public.workspaces to service_role;
grant select on public.workspace_members to service_role;
grant select, insert, update, delete on public.papers to service_role;
grant select, insert, update, delete on public.paper_docs to service_role;
revoke all on public.app_settings from anon, authenticated;

revoke all on function public.join_workspace(text) from public;
revoke all on function public.create_workspace(text, text) from public;
revoke all on function public.create_workspace_for_owner(text) from public;
revoke all on function public.rotate_invite_code(uuid) from public;
grant execute on function public.join_workspace(text) to authenticated;
grant execute on function public.create_workspace(text, text) to authenticated;
grant execute on function public.create_workspace_for_owner(text) to authenticated;
grant execute on function public.rotate_invite_code(uuid) to authenticated;
grant execute on function public.join_workspace(text) to service_role;
grant execute on function public.create_workspace(text, text) to service_role;
grant execute on function public.create_workspace_for_owner(text) to service_role;
grant execute on function public.rotate_invite_code(uuid) to service_role;

-- ========== 私有存储桶 ==========

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('papers', 'papers', false, 52428800, array['application/pdf'])
on conflict (id) do update
set public = false,
    file_size_limit = 52428800,
    allowed_mime_types = array['application/pdf'];

drop policy if exists papers_storage_read on storage.objects;
create policy papers_storage_read on storage.objects
for select to authenticated
using (
  bucket_id = 'papers'
  and public.is_workspace_member(public.storage_workspace_id(name))
);

drop policy if exists papers_storage_insert on storage.objects;
create policy papers_storage_insert on storage.objects
for insert to authenticated
with check (
  bucket_id = 'papers'
  and public.is_workspace_member(public.storage_workspace_id(name))
);

drop policy if exists papers_storage_delete on storage.objects;
create policy papers_storage_delete on storage.objects
for delete to authenticated
using (
  bucket_id = 'papers'
  and public.is_workspace_member(public.storage_workspace_id(name))
);

-- ========== 初始数据 ==========

insert into public.app_settings (key, value)
values ('admin_code', 'PzDJd4zi0FdRbVx41Q8WbaYF5jmD')
on conflict (key) do nothing;

insert into public.workspaces (name, invite_code)
values ('山海文献库', 'DTW8VS')
on conflict (invite_code) do nothing;

commit;
