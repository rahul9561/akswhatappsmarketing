-- Post-migration assertions for the CI job in
-- `.github/workflows/migrations.yml`.
--
-- `supabase db reset` already fails on any statement Postgres rejects,
-- so this is not about syntax. It's about the quieter failure: a
-- migration that applies cleanly and does nothing. Every DDL statement
-- in this repo is guarded with IF NOT EXISTS / ON CONFLICT so the files
-- can be re-run safely, and that same guard turns a typo'd object name
-- into a silent no-op with a green checkmark.
--
-- Keep this thin. It is a smoke test for "did the migrations actually
-- build the schema", not a spec of it — asserting every column here
-- would just be the migrations restated in a second place, drifting.
DO $$
BEGIN
  -- The core tables, from 001.
  IF to_regclass('public.messages') IS NULL THEN
    RAISE EXCEPTION 'public.messages is missing — migrations did not apply';
  END IF;
  IF to_regclass('public.whatsapp_config') IS NULL THEN
    RAISE EXCEPTION 'public.whatsapp_config is missing — migrations did not apply';
  END IF;

  -- Supabase provides the storage schema; migrations 016/020/023 write
  -- to it. If it is absent the bucket migrations silently accomplish
  -- nothing, which is precisely the case a plain "no errors" run hides.
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE EXCEPTION
      'storage.buckets is missing — the storage schema was not available when the bucket migrations ran';
  END IF;

  -- Buckets are UPSERTed, so their absence means the INSERT never ran.
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'chat-media') THEN
    RAISE EXCEPTION 'the chat-media bucket row was not created (migration 023)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'flow-media') THEN
    RAISE EXCEPTION 'the flow-media bucket row was not created (migration 016)';
  END IF;

  -- Account scoping (017) is load-bearing for every RLS policy.
  IF to_regclass('public.accounts') IS NULL THEN
    RAISE EXCEPTION 'public.accounts is missing — migration 017 did not apply';
  END IF;

  -- SaaS billing (040). Plans are UPSERTed via ON CONFLICT DO NOTHING,
  -- so their absence means the seed INSERT never ran.
  IF to_regclass('public.subscriptions') IS NULL THEN
    RAISE EXCEPTION 'public.subscriptions is missing — migration 040 did not apply';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM plans WHERE slug = 'starter') THEN
    RAISE EXCEPTION 'the starter plan seed row was not created (migration 040)';
  END IF;

  -- DB-level plan-limit enforcement (041). Its absence would silently
  -- turn a hard limit into an unenforced one.
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'enforce_contacts_limit'
  ) THEN
    RAISE EXCEPTION 'enforce_contacts_limit trigger is missing — migration 041 did not apply';
  END IF;

  -- GST invoicing (043). Every DDL there is IF NOT EXISTS-guarded, so
  -- assert the load-bearing pieces actually exist: the number
  -- sequence, the seller settings, the audit trail, the immutability
  -- trigger, the issuing function, and the new invoice columns.
  IF to_regclass('public.invoice_sequences') IS NULL THEN
    RAISE EXCEPTION 'public.invoice_sequences is missing — migration 043 did not apply';
  END IF;
  IF to_regclass('public.platform_billing_settings') IS NULL THEN
    RAISE EXCEPTION 'public.platform_billing_settings is missing — migration 043 did not apply';
  END IF;
  IF to_regclass('public.billing_audit_log') IS NULL THEN
    RAISE EXCEPTION 'public.billing_audit_log is missing — migration 043 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'enforce_invoice_immutability'
  ) THEN
    RAISE EXCEPTION 'enforce_invoice_immutability trigger is missing — migration 043 did not apply';
  END IF;
  IF to_regprocedure('public.void_invoice(uuid, text, uuid)') IS NULL THEN
    RAISE EXCEPTION 'void_invoice() is missing — migration 043 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc WHERE proname = 'issue_invoice'
  ) THEN
    RAISE EXCEPTION 'issue_invoice() is missing — migration 043 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'invoices' AND column_name = 'tax_treatment'
  ) THEN
    RAISE EXCEPTION 'invoices.tax_treatment is missing — migration 043 did not apply';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_indexes WHERE indexname = 'idx_invoices_payment_id_new'
  ) THEN
    RAISE EXCEPTION 'idx_invoices_payment_id_new is missing — invoice payment idempotency not enforced (043)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'prevent_account_delete_with_financial_records'
  ) THEN
    RAISE EXCEPTION 'prevent_account_delete_with_financial_records trigger is missing — accounts with invoices are deletable (043)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'invoices' AND column_name = 'discount_amount'
  ) THEN
    RAISE EXCEPTION 'invoices.discount_amount is missing — migration 043 did not apply';
  END IF;
  -- Client roles must never be able to mint invoices directly.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated')
     AND has_function_privilege('authenticated', 'public.void_invoice(uuid, text, uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated can execute void_invoice() — 043 REVOKEs did not apply';
  END IF;

  RAISE NOTICE 'schema verification passed';
END
$$;

-- Two things this file has already been burned by, both verified in CI
-- rather than assumed:
--
-- 1. It must contain EXACTLY ONE statement. `supabase db query --file`
--    sends the whole file as a prepared statement, and a second
--    top-level statement fails with the distinctly unhelpful "cannot
--    insert multiple commands into a prepared statement" (commit
--    f91a6c8). Add assertions INSIDE the DO block above; do not append
--    a second one.
--
-- 2. A RAISE in here really does fail the job. A deliberately false
--    assertion (commit 42c7db0, run 31579334056) surfaced as
--    `failed to execute query: error: ...` and exited 1. This is not a
--    decorative green tick.
