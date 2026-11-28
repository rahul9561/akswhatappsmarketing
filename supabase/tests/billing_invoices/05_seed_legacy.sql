-- Pre-043 state: applied AFTER 040 and BEFORE 043, so the tests prove
-- 043 builds cleanly over real historical data — including the G1
-- shape (two legacy invoices for ONE payment, from
-- subscription.activated + subscription.charged) — without changing a
-- single pre-existing value (see the fingerprint check in run.sh).

INSERT INTO auth.users (id) VALUES
  ('00000000-0000-0000-0000-00000000a5e1'),   -- owner of Acme (a1)
  ('00000000-0000-0000-0000-00000000b5e1');   -- admin of Other Co (a3)

INSERT INTO accounts (id, name) VALUES
  ('00000000-0000-0000-0000-0000000000a1', 'Acme Legacy Co'),
  ('00000000-0000-0000-0000-0000000000a2', 'Doomed Co'),
  ('00000000-0000-0000-0000-0000000000a3', 'Other Co');

INSERT INTO profiles (user_id, account_id, account_role) VALUES
  ('00000000-0000-0000-0000-00000000a5e1', '00000000-0000-0000-0000-0000000000a1', 'owner'),
  ('00000000-0000-0000-0000-00000000b5e1', '00000000-0000-0000-0000-0000000000a3', 'admin');

INSERT INTO subscriptions (id, account_id, plan_id, status, billing_cycle, provider_subscription_id, current_period_start, current_period_end)
SELECT '00000000-0000-0000-0000-00000000d001', '00000000-0000-0000-0000-0000000000a1', id, 'active', 'monthly',
       'sub_legacy1', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'
FROM plans WHERE slug = 'business';

INSERT INTO payments (id, account_id, subscription_id, provider, provider_payment_id, amount, currency, status, method, paid_at)
VALUES
  ('00000000-0000-0000-0000-00000000aa01', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000d001',
   'razorpay', 'pay_legacy1', 2499.00, 'INR', 'captured', 'card', '2026-01-01T00:00:00Z'),
  ('00000000-0000-0000-0000-00000000aa02', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000d001',
   'razorpay', 'pay_legacy_failed', 2499.00, 'INR', 'failed', NULL, NULL),
  ('00000000-0000-0000-0000-00000000aa03', '00000000-0000-0000-0000-0000000000a3', NULL,
   'razorpay', 'pay_other1', 999.00, 'INR', 'captured', 'upi', '2026-01-02T00:00:00Z');

INSERT INTO invoices (id, account_id, subscription_id, payment_id, invoice_number, amount, tax, total, currency, status, issued_at)
VALUES
  ('00000000-0000-0000-0000-0000000001e1', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000d001',
   '00000000-0000-0000-0000-00000000aa01', 'INV-202601-AAAA1111', 2499.00, 0, 2499.00, 'INR', 'paid', '2026-01-01T00:00:00Z'),
  ('00000000-0000-0000-0000-0000000001e2', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000d001',
   '00000000-0000-0000-0000-00000000aa01', 'INV-202601-BBBB2222', 2499.00, 0, 2499.00, 'INR', 'paid', '2026-01-01T00:00:00Z'),
  ('00000000-0000-0000-0000-0000000001e3', '00000000-0000-0000-0000-0000000000a3', NULL,
   '00000000-0000-0000-0000-00000000aa03', 'INV-202601-CCCC3333', 999.00, 0, 999.00, 'INR', 'paid', '2026-01-02T00:00:00Z');

INSERT INTO billing_details (account_id, company_name, billing_email, billing_address, gstin, tax_id)
VALUES ('00000000-0000-0000-0000-0000000000a1', 'Acme Pvt Ltd', 'ap@acme.test', '1 Street, Pune', 'free text gstin', NULL);

INSERT INTO billing_webhook_events (provider, provider_event_id, event_type, payload, processed_at)
VALUES ('razorpay', 'subscription.charged:pay_legacy1:1700000000', 'subscription.charged', '{"x":1}', '2026-01-01T00:00:05Z');
