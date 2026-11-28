-- Fingerprint of every PRE-043 column of every pre-existing billing
-- row. run.sh captures it before 043 and again after, and requires
-- the two to be identical: 043 must not change one historical value.
SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
  SELECT 'sub:' || row(id, account_id, plan_id, status, billing_cycle, provider, provider_customer_id,
                       provider_subscription_id, current_period_start, current_period_end, trial_ends_at,
                       cancel_at_period_end, canceled_at, created_at, updated_at)::text AS t
    FROM subscriptions
  UNION ALL
  SELECT 'pay:' || row(id, account_id, subscription_id, provider, provider_payment_id, provider_order_id, amount,
                       currency, status, method, paid_at, metadata, created_at)::text
    FROM payments
  UNION ALL
  SELECT 'inv:' || row(id, account_id, subscription_id, payment_id, invoice_number, provider_invoice_id, amount,
                       tax, total, currency, status, invoice_url, invoice_pdf_url, issued_at, created_at)::text
    FROM invoices
  UNION ALL
  SELECT 'bd:' || row(account_id, company_name, billing_email, billing_address, gstin, tax_id, created_at, updated_at)::text
    FROM billing_details
  UNION ALL
  SELECT 'evt:' || row(id, provider, provider_event_id, event_type, payload, processed_at, created_at)::text
    FROM billing_webhook_events
  UNION ALL
  SELECT 'acct:' || row(id, name, created_at, updated_at)::text FROM accounts
  UNION ALL
  SELECT 'plan:' || row(p.*)::text FROM plans p
) s;
