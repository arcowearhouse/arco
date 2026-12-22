-- ============================================================================
-- Arco Edit/Delete group B: delete policies for guarded master/recipe deletes.
--
-- Run once in the Supabase SQL Editor for the Arco project. Safe to re-run.
-- This migration does not delete or change any data.
--
-- The application checks references before deleting:
--   * godowns, machines, packaging types, expense categories, cash accounts
--     and processing types are blocked while entries still use them;
--   * recipes are blocked while a production batch references them, and the
--     recipe header policy below still requires its items to be removed first;
--   * opening rows cascaded by a master delete are limited to stock, party,
--     bardana and cash kinds.
-- Foreign keys remain a second line of defence.
--
-- Until this file is run, the new Delete buttons can report a permission
-- message on projects where the restrictive RLS migrations are live.
-- ============================================================================

-- Keep the role helper available even if this is run before the earlier
-- delete-policy file. This is the same normalisation used by the app.
create or replace function public.current_app_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when p.role::text in ('owner_admin', 'owner', 'admin') then 'owner_admin'
    when p.role::text in (
      'storekeeper', 'production_operator', 'gate_operator',
      'accountant', 'hr_payroll', 'read_only_manager'
    ) then p.role::text
    else null
  end
  from public.profiles p
  where p.id = auth.uid()
$$;

revoke execute on function public.current_app_role() from public;
grant execute on function public.current_app_role() to authenticated;

-- Owner/Admin-only guarded master deletes. The DO block skips a table if an
-- optional earlier migration has not created it yet (notably
-- processing_types), so the rest of this file can still be applied.
do $$
declare
  t text;
begin
  foreach t in array array[
    'godowns',
    'machines',
    'packaging_types',
    'expense_categories',
    'cash_accounts',
    'processing_types'
  ] loop
    if to_regclass(format('public.%I', t)) is not null then
      execute format('alter table public.%I enable row level security', t);
      execute format('grant delete on public.%I to authenticated', t);
      execute format(
        'drop policy if exists "delete owner_admin group b" on public.%I', t);
      execute format(
        'create policy "delete owner_admin group b" on public.%I ' ||
        'for delete using (public.current_app_role() = ''owner_admin'')', t);
    end if;
  end loop;
end $$;

-- Recipe delete follows the production-write gate used by the server action
-- (Owner/Admin or Production Operator). Items are deleted first; the header
-- can then be deleted only while it has no items. A batch reference is
-- blocked by the action and by the production_batches foreign key.
do $$
begin
  if to_regclass('public.recipe_items') is not null then
    alter table public.recipe_items enable row level security;
    grant delete on public.recipe_items to authenticated;
    drop policy if exists "delete production writers group b"
      on public.recipe_items;
    create policy "delete production writers group b"
      on public.recipe_items
      for delete
      using (
        public.current_app_role() in ('owner_admin', 'production_operator'));
  end if;

  if to_regclass('public.recipes') is not null then
    alter table public.recipes enable row level security;
    grant delete on public.recipes to authenticated;
    drop policy if exists "delete lineless recipe only" on public.recipes;
    create policy "delete lineless recipe only"
      on public.recipes
      for delete
      using (
        public.current_app_role() in ('owner_admin', 'production_operator')
        and not exists (
          select 1
          from public.recipe_items
          where recipe_items.recipe_id = recipes.id
        ));
  end if;
end $$;

-- Master delete may cascade only its own opening row. Extend the earlier
-- stock/party opening policy to bardana (packaging type) and cash (cash
-- account). Payroll openings are deliberately not included.
do $$
begin
  if to_regclass('public.opening_balances') is not null then
    alter table public.opening_balances enable row level security;
    grant delete on public.opening_balances to authenticated;
    drop policy if exists "delete owner_admin opening"
      on public.opening_balances;
    create policy "delete owner_admin opening"
      on public.opening_balances
      for delete
      using (
        public.current_app_role() = 'owner_admin'
        and balance_kind in ('stock', 'party', 'bardana', 'cash'));
  end if;
end $$;
