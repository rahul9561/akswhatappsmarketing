-- ============================================================
-- READ-ONLY preflight for 043_billing_invoices.sql. Changes nothing.
-- Run against the target database BEFORE applying 043:
--
--   psql "$DATABASE_URL" -f supabase/preflight/043_billing_invoices.preflight.sql
--
-- (or paste into the Supabase SQL editor). Every row must say PASS
-- (INFO rows are informational). Any FAIL means: do not apply yet.
-- ============================================================
WITH checks(sort, check_name, status, detail) AS (
  SELECT 1, 'postgres version >= 13', CASE WHEN current_setting('server_version_num')::int >= 130000 THEN 'PASS' ELSE 'FAIL' END,
         current_setting('server_version')
  UNION ALL
  SELECT 2, '040 tables present',
         CASE WHEN to_regclass('public.subscriptions') IS NOT NULL AND to_regclass('public.payments') IS NOT NULL
                   AND to_regclass('public.invoices') IS NOT NULL AND to_regclass('public.billing_details') IS NOT NULL
                   AND to_regclass('public.billing_webhook_events') IS NOT NULL AND to_regclass('public.plans') IS NOT NULL
              THEN 'PASS' ELSE 'FAIL' END,
         'subscriptions, payments, invoices, billing_details, billing_webhook_events, plans'
  UNION ALL
  SELECT 3, 'helper functions present (001/017)',
         CASE WHEN to_regprocedure('public.update_updated_at_column()') IS NOT NULL
                   AND to_regprocedure('public.is_account_member(uuid, account_role_enum)') IS NOT NULL
              THEN 'PASS' ELSE 'FAIL' END,
         'update_updated_at_column(), is_account_member()'
  UNION ALL
  SELECT 4, 'auth.users present', CASE WHEN to_regclass('auth.users') IS NOT NULL THEN 'PASS' ELSE 'FAIL' END, 'FK target for created_by / voided_by / updated_by'
  UNION ALL
  SELECT 5, 'Supabase roles present',
         CASE WHEN (SELECT count(*) FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')) = 3 THEN 'PASS' ELSE 'FAIL' END,
         'anon, authenticated, service_role'
  UNION ALL
  SELECT 6, 'Asia/Kolkata time zone known',
         CASE WHEN EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = 'Asia/Kolkata') THEN 'PASS' ELSE 'FAIL' END,
         'financial-year boundaries are computed in IST'
  UNION ALL
  SELECT 7, 'no negative payment amounts',
         CASE WHEN (SELECT count(*) FROM payments WHERE amount < 0) = 0 THEN 'PASS' ELSE 'FAIL' END,
         (SELECT count(*) FROM payments WHERE amount < 0)::text || ' row(s) would violate payments_amount_refunded_range'
  UNION ALL
  SELECT 8, 'no invoice numbers in the new WACRM/ namespace',
         CASE WHEN (SELECT count(*) FROM invoices WHERE invoice_number LIKE 'WACRM/%') = 0 THEN 'PASS' ELSE 'FAIL' END,
         (SELECT count(*) FROM invoices WHERE invoice_number LIKE 'WACRM/%')::text || ' existing row(s) could collide with new numbers'
  UNION ALL
  SELECT 9, '043 objects not already present',
         CASE WHEN to_regclass('public.invoice_sequences') IS NULL AND to_regclass('public.platform_billing_settings') IS NULL
                   AND to_regclass('public.billing_audit_log') IS NULL AND to_regclass('public.account_deactivations') IS NULL
                   AND NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname IN ('issue_invoice', 'void_invoice', 'invoice_financial_year',
                                   'invoice_line_items_sum', 'prevent_account_delete_with_financial_records'))
              THEN 'PASS' ELSE 'INFO' END,
         'INFO = 043 (or a same-named object) already exists; re-running 043 is safe, but review any object you did not create'
  UNION ALL
  SELECT 10, 'legacy invoices (unchanged by 043)', 'INFO', (SELECT count(*) FROM invoices)::text || ' invoice row(s)'
  UNION ALL
  SELECT 11, 'payments with >1 legacy invoice (G1, left unchanged)', 'INFO',
         (SELECT count(*) FROM (SELECT payment_id FROM invoices WHERE payment_id IS NOT NULL GROUP BY payment_id HAVING count(*) > 1) d)::text
  UNION ALL
  SELECT 12, 'accounts that become non-deletable after 043', 'INFO',
         (SELECT count(*) FROM accounts a WHERE EXISTS (SELECT 1 FROM invoices i WHERE i.account_id = a.id)
                                           OR EXISTS (SELECT 1 FROM payments p WHERE p.account_id = a.id))::text
         || ' account(s) with invoices/payments; redeem_invitation() on such an account will now raise instead of cascading'
  UNION ALL
  SELECT 13, 'unprocessed webhook events (become retryable after 043)', 'INFO',
         (SELECT count(*) FROM billing_webhook_events WHERE processed_at IS NULL)::text
         || ' — with the NEW webhook code, a redelivery of one of these is processed instead of skipped'
)
SELECT check_name, status, detail FROM checks ORDER BY sort;
