-- ============================================================
-- ROLLBACK for 043_billing_invoices.sql — NOT a migration.
-- Lives outside supabase/migrations/ so `supabase db reset/push`
-- never runs it. Apply by hand, in one transaction:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 --single-transaction \
--        -f supabase/rollbacks/043_billing_invoices.down.sql
--
-- PREFER NOT TO USE THIS. 043 is additive and the pre-043
-- application code runs unchanged on a 043 schema (verified in
-- supabase/tests/billing_invoices), so "roll back the app deploy,
-- keep the schema" is the normal recovery path. This script exists
-- for "043 itself is wrong and must be removed before any real
-- invoice depends on it".
--
-- SAFETY: refuses to run once any GST invoice (tax_treatment set) or
-- audit row exists, because dropping the 043 columns would destroy
-- issued tax invoices' breakdown and snapshots — statutory records.
-- Overriding requires an explicit, deliberate session setting:
--   SET wacrm.force_rollback_043 = 'destroy-gst-invoice-data';
-- (and you should pg_dump invoices/billing_audit_log first).
--
-- Never touches pre-043 columns or rows: legacy invoices, payments,
-- subscriptions, billing_details and webhook events keep every value
-- they had before 043 (the suite fingerprints this).
-- ============================================================

DO $$
DECLARE
  v_new_invoices INTEGER := 0;
  v_audit INTEGER := 0;
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'invoices' AND column_name = 'tax_treatment') THEN
    EXECUTE 'SELECT count(*) FROM invoices WHERE tax_treatment IS NOT NULL' INTO v_new_invoices;
  END IF;
  IF to_regclass('public.billing_audit_log') IS NOT NULL THEN
    EXECUTE 'SELECT count(*) FROM billing_audit_log' INTO v_audit;
  END IF;

  IF (v_new_invoices > 0 OR v_audit > 0)
     AND current_setting('wacrm.force_rollback_043', true) IS DISTINCT FROM 'destroy-gst-invoice-data' THEN
    RAISE EXCEPTION
      'Refusing to roll back 043: % GST invoice(s) and % audit row(s) exist. Roll back the application instead, or see the header of this file.',
      v_new_invoices, v_audit;
  END IF;
END
$$;

-- Account guard + deactivations. NOTE: once these are gone, deleting
-- an account cascades to its billing rows again (040 behaviour).
DROP TRIGGER IF EXISTS prevent_account_delete_with_financial_records ON accounts;
DROP FUNCTION IF EXISTS prevent_account_delete_with_financial_records();
DROP TABLE IF EXISTS account_deactivations;

-- Functions and triggers first (they reference the columns below).
DROP TRIGGER IF EXISTS enforce_invoice_immutability ON invoices;
DROP FUNCTION IF EXISTS enforce_invoice_immutability();
DROP FUNCTION IF EXISTS issue_invoice(
  UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, JSONB, JSONB, TEXT, UUID, TEXT, TEXT, TEXT,
  NUMERIC, NUMERIC
);
DROP FUNCTION IF EXISTS void_invoice(UUID, TEXT, UUID);

DROP TABLE IF EXISTS billing_audit_log;              -- drops its trigger too
DROP FUNCTION IF EXISTS billing_audit_log_append_only();
DROP TABLE IF EXISTS invoice_sequences;
DROP FUNCTION IF EXISTS invoice_financial_year(TIMESTAMPTZ);
DROP TABLE IF EXISTS platform_billing_settings;

-- invoices
DROP INDEX IF EXISTS idx_invoices_fy_sequence;
DROP INDEX IF EXISTS idx_invoices_payment_id_new;
DROP INDEX IF EXISTS idx_invoices_payment;
DROP INDEX IF EXISTS idx_invoices_issued_at;
DROP INDEX IF EXISTS idx_invoices_status;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_gst_rate_consistency;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_gst_consistency;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_source_check;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_tax_treatment_check;
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_discount_non_negative;
DROP FUNCTION IF EXISTS invoice_line_items_sum(JSONB, TEXT);
ALTER TABLE invoices
  DROP COLUMN IF EXISTS tax_treatment,
  DROP COLUMN IF EXISTS gross_amount,
  DROP COLUMN IF EXISTS discount_amount,
  DROP COLUMN IF EXISTS financial_year,
  DROP COLUMN IF EXISTS sequence_number,
  DROP COLUMN IF EXISTS place_of_supply_state_code,
  DROP COLUMN IF EXISTS gst_rate,
  DROP COLUMN IF EXISTS cgst_rate,
  DROP COLUMN IF EXISTS cgst_amount,
  DROP COLUMN IF EXISTS sgst_rate,
  DROP COLUMN IF EXISTS sgst_amount,
  DROP COLUMN IF EXISTS igst_rate,
  DROP COLUMN IF EXISTS igst_amount,
  DROP COLUMN IF EXISTS seller_snapshot,
  DROP COLUMN IF EXISTS buyer_snapshot,
  DROP COLUMN IF EXISTS line_items,
  DROP COLUMN IF EXISTS source,
  DROP COLUMN IF EXISTS created_by,
  DROP COLUMN IF EXISTS notes,
  DROP COLUMN IF EXISTS voided_at,
  DROP COLUMN IF EXISTS void_reason,
  DROP COLUMN IF EXISTS voided_by;

-- billing_details
ALTER TABLE billing_details DROP CONSTRAINT IF EXISTS billing_details_state_code_format;
ALTER TABLE billing_details
  DROP COLUMN IF EXISTS city,
  DROP COLUMN IF EXISTS state,
  DROP COLUMN IF EXISTS state_code,
  DROP COLUMN IF EXISTS pincode,
  DROP COLUMN IF EXISTS country;

-- payments
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amount_refunded_range;
ALTER TABLE payments
  DROP COLUMN IF EXISTS amount_refunded,
  DROP COLUMN IF EXISTS refunded_at;

-- billing_webhook_events
ALTER TABLE billing_webhook_events
  DROP COLUMN IF EXISTS attempts,
  DROP COLUMN IF EXISTS last_error,
  DROP COLUMN IF EXISTS last_attempt_at;
