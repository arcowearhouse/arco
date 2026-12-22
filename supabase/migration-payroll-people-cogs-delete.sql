-- ============================================================================
-- Arco Group C: Edit/Delete for employees/payroll, people, COGS, chat.
-- Run once in Supabase SQL Editor (Arco project). Safe to re-run.
-- Code is safe before this runs: new columns/tables are probed and
-- skipped when missing, and every hard delete is verified by the rows
-- returned, so a missing DELETE policy reports a clear permission
-- message instead of a false success. Until this runs, deletes of
-- attendance / advances / payroll rows / employees / COGS approvals
-- will show that permission message; edits and reversals (mirror cash
-- rows, status flips) work without it.
-- ============================================================================

-- --- Advance idempotency token + cash-leg account ---------------------------
alter table public.employee_advances
  add column if not exists client_token text,
  add column if not exists account text
    check (account in ('cash', 'bank', 'online')),
  add column if not exists cash_account_id uuid
    references public.cash_accounts(id) on delete set null;
create unique index if not exists ux_employee_advances_client_token
  on public.employee_advances (client_token);

-- --- Which advances a payroll run recovered (exact restore on reverse) -----
create table if not exists public.payroll_advance_recoveries (
  id uuid primary key default uuid_generate_v4(),
  payroll_id uuid not null references public.payroll_periods(id) on delete cascade,
  advance_id uuid not null references public.employee_advances(id) on delete restrict,
  amount numeric(15,2) not null check (amount > 0),
  created_at timestamptz not null default now(),
  unique (payroll_id, advance_id)
);
create index if not exists idx_payroll_advance_recoveries_payroll
  on public.payroll_advance_recoveries (payroll_id);
alter table public.payroll_advance_recoveries enable row level security;
drop policy if exists "select payroll readers" on public.payroll_advance_recoveries;
create policy "select payroll readers" on public.payroll_advance_recoveries
  for select using (public.current_app_role() in ('owner_admin', 'hr_payroll', 'accountant'));
drop policy if exists "insert payroll writers" on public.payroll_advance_recoveries;
create policy "insert payroll writers" on public.payroll_advance_recoveries
  for insert with check (public.current_app_role() in ('owner_admin', 'hr_payroll'));
drop policy if exists "delete payroll writers" on public.payroll_advance_recoveries;
create policy "delete payroll writers" on public.payroll_advance_recoveries
  for delete using (public.current_app_role() in ('owner_admin', 'hr_payroll'));
grant select, insert, delete on public.payroll_advance_recoveries to authenticated;

-- --- DELETE policies (role gates mirror the server actions) -----------------
grant delete on public.attendance, public.employee_advances,
  public.payroll_periods, public.employees to authenticated;
grant delete on public.payroll_payments to authenticated;

drop policy if exists "delete payroll writers" on public.attendance;
create policy "delete payroll writers" on public.attendance
  for delete using (public.current_app_role() in ('owner_admin', 'hr_payroll'));

drop policy if exists "delete payroll writers" on public.employee_advances;
create policy "delete payroll writers" on public.employee_advances
  for delete using (public.current_app_role() in ('owner_admin', 'hr_payroll'));

drop policy if exists "delete payroll writers" on public.payroll_periods;
create policy "delete payroll writers" on public.payroll_periods
  for delete using (public.current_app_role() in ('owner_admin', 'hr_payroll'));

-- Deleting a payment is a cash-handling action: same gate as paying.
drop policy if exists "delete payroll pay writers" on public.payroll_payments;
create policy "delete payroll pay writers" on public.payroll_payments
  for delete using (public.current_app_role() in ('owner_admin', 'hr_payroll', 'accountant'));

-- Employee hard delete is Owner/Admin only (master data), and the server
-- blocks it while attendance/payroll/advance history references the row.
drop policy if exists "delete owner_admin" on public.employees;
create policy "delete owner_admin" on public.employees
  for delete using (public.current_app_role() = 'owner_admin');

-- COGS approval delete: same writers as save (Owner/Admin + Accountant).
grant delete on public.pl_cogs_approvals to authenticated;
drop policy if exists "delete finance writers" on public.pl_cogs_approvals;
create policy "delete finance writers" on public.pl_cogs_approvals
  for delete using (public.current_app_role() in ('owner_admin', 'accountant'));
