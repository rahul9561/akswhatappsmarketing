-- Security, isolation, uniqueness, compatibility. Runs after
-- 10_assertions.sql. Uses SET ROLE + JWT-claim GUCs to act as real
-- Supabase client roles; RLS is evaluated by the verbatim 017
-- is_account_member() (see 00_supabase_stubs.sql).

-- =====================================================================
-- RLS: user A = OWNER of Acme (a1). Even the highest tenant role can
-- read only its own billing rows and can write none of them.
-- =====================================================================
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000a5e1', false);
DO $$
DECLARE n INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM invoices) THEN RAISE EXCEPTION 'FAIL owner cannot see own invoices'; END IF;
  IF EXISTS (SELECT 1 FROM invoices WHERE account_id <> '00000000-0000-0000-0000-0000000000a1') THEN RAISE EXCEPTION 'FAIL owner sees another account''s invoices'; END IF;
  IF EXISTS (SELECT 1 FROM payments WHERE account_id <> '00000000-0000-0000-0000-0000000000a1') THEN RAISE EXCEPTION 'FAIL cross-account payments'; END IF;
  IF EXISTS (SELECT 1 FROM subscriptions WHERE account_id <> '00000000-0000-0000-0000-0000000000a1') THEN RAISE EXCEPTION 'FAIL cross-account subscriptions'; END IF;
  IF EXISTS (SELECT 1 FROM billing_details WHERE account_id <> '00000000-0000-0000-0000-0000000000a1') THEN RAISE EXCEPTION 'FAIL cross-account billing_details'; END IF;

  -- Platform-only tables: invisible even to an owner.
  IF EXISTS (SELECT 1 FROM billing_audit_log) THEN RAISE EXCEPTION 'FAIL audit log visible to tenant'; END IF;
  IF EXISTS (SELECT 1 FROM invoice_sequences) THEN RAISE EXCEPTION 'FAIL sequences visible to tenant'; END IF;
  IF EXISTS (SELECT 1 FROM billing_webhook_events) THEN RAISE EXCEPTION 'FAIL webhook events visible to tenant'; END IF;

  -- Writes to invoices: no UPDATE/DELETE/INSERT policy exists.
  UPDATE invoices SET total = 0, amount = 0; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL owner updated % invoices', n; END IF;
  DELETE FROM invoices; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL owner deleted % invoices', n; END IF;
  BEGIN
    INSERT INTO invoices (account_id, invoice_number, amount, total, status)
    VALUES ('00000000-0000-0000-0000-0000000000a1', 'FORGED-1', 1, 1, 'paid');
    RAISE EXCEPTION 'FAIL owner inserted an invoice';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  UPDATE payments SET status = 'captured', amount_refunded = 0; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL owner updated payments'; END IF;
  UPDATE invoice_sequences SET last_number = 0; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL owner reset the invoice counter'; END IF;
  UPDATE billing_audit_log SET reason = 'x'; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL owner touched audit log'; END IF;
  BEGIN
    INSERT INTO billing_audit_log (actor_type, action, entity_type) VALUES ('system', 'forged', 'invoice');
    RAISE EXCEPTION 'FAIL owner wrote an audit row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO platform_billing_settings (legal_name) VALUES ('Forged Seller');
    RAISE EXCEPTION 'FAIL owner wrote seller settings';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- The issuing / voiding functions: permission denied outright.
  BEGIN
    PERFORM issue_invoice(
      '00000000-0000-0000-0000-0000000000a1', NULL, NULL, 'INR', 'paid', 'non_gst', NULL, NULL,
      1, 0, 0, 0, 0, 0, 0, 1, '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'manual');
    RAISE EXCEPTION 'FAIL authenticated executed issue_invoice';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM void_invoice('00000000-0000-0000-0000-0000000001e1', 'x', NULL);
    RAISE EXCEPTION 'FAIL authenticated executed void_invoice';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- billing_details stays tenant-writable (admin+, existing 040 policy),
  -- now with validated structured address.
  UPDATE billing_details SET state = 'Maharashtra', state_code = '27', pincode = '411001'
    WHERE account_id = '00000000-0000-0000-0000-0000000000a1';
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL owner cannot update own billing_details'; END IF;
  BEGIN
    UPDATE billing_details SET state_code = '7' WHERE account_id = '00000000-0000-0000-0000-0000000000a1';
    RAISE EXCEPTION 'FAIL malformed state_code accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  RAISE NOTICE 'ok  owner of a1: reads only a1 billing rows; cannot write invoices/payments/sequences/audit/settings or run issue/void';
END $$;

-- =====================================================================
-- RLS: user B = ADMIN of Other Co (a3) sees a3 only.
-- =====================================================================
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000b5e1', false);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM invoices WHERE invoice_number = 'INV-202601-CCCC3333') THEN RAISE EXCEPTION 'FAIL B cannot see own invoice'; END IF;
  IF EXISTS (SELECT 1 FROM invoices WHERE account_id <> '00000000-0000-0000-0000-0000000000a3') THEN RAISE EXCEPTION 'FAIL B sees a1 invoices'; END IF;
  IF EXISTS (SELECT 1 FROM payments WHERE account_id <> '00000000-0000-0000-0000-0000000000a3') THEN RAISE EXCEPTION 'FAIL B sees a1 payments'; END IF;
  RAISE NOTICE 'ok  admin of a3 sees only a3 invoices and payments';
END $$;

-- =====================================================================
-- RLS: signed-out (anon) and a signed-in user with no account.
-- =====================================================================
SELECT set_config('request.jwt.claim.sub', '', false);
RESET ROLE;
SET ROLE anon;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM invoices) OR EXISTS (SELECT 1 FROM payments) OR EXISTS (SELECT 1 FROM billing_details) THEN
    RAISE EXCEPTION 'FAIL anon can read billing rows';
  END IF;
  RAISE NOTICE 'ok  anon reads no invoices/payments/billing_details';
END $$;
RESET ROLE;
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000ff', false);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM invoices) THEN RAISE EXCEPTION 'FAIL non-member reads invoices'; END IF;
  RAISE NOTICE 'ok  authenticated non-member reads no invoices';
END $$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', false);

-- =====================================================================
-- Even the trusted server role cannot edit/delete an issued invoice.
-- =====================================================================
SET ROLE service_role;
DO $$
DECLARE blocked BOOLEAN;
BEGIN
  blocked := false; BEGIN UPDATE invoices SET total = 1, amount = 1 WHERE invoice_number = 'INV-202601-CCCC3333'; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL service_role edited an issued invoice'; END IF;
  blocked := false; BEGIN DELETE FROM invoices WHERE invoice_number = 'INV-202601-CCCC3333'; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL service_role deleted an issued invoice'; END IF;
  blocked := false; BEGIN UPDATE billing_audit_log SET reason = 'x'; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL service_role edited audit log'; END IF;
  blocked := false; BEGIN DELETE FROM billing_audit_log; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL service_role deleted audit log'; END IF;
  RAISE NOTICE 'ok  service_role (BYPASSRLS) still cannot edit/delete issued invoices or audit rows';
END $$;

-- =====================================================================
-- Compatibility: the CURRENTLY DEPLOYED (pre-043) code's write shapes
-- still work once 043 is applied — so applying 043 before deploying
-- the new code is safe.
-- =====================================================================
DO $$
BEGIN
  -- webhook-events.ts (old): claim insert without attempts/last_attempt_at
  INSERT INTO billing_webhook_events (provider, provider_event_id, event_type, payload)
  VALUES ('razorpay', 'subscription.charged:pay_old_code:1', 'subscription.charged', '{}');
  IF (SELECT attempts FROM billing_webhook_events WHERE provider_event_id = 'subscription.charged:pay_old_code:1') <> 1 THEN
    RAISE EXCEPTION 'FAIL attempts default';
  END IF;
  UPDATE billing_webhook_events SET processed_at = now() WHERE provider_event_id = 'subscription.charged:pay_old_code:1';

  -- sync.ts recordPayment (old): upsert on (provider, provider_payment_id)
  INSERT INTO payments (account_id, subscription_id, provider, provider_payment_id, provider_order_id, amount, currency, status, method, paid_at, metadata)
  VALUES ('00000000-0000-0000-0000-0000000000a1', NULL, 'razorpay', 'pay_old_code', NULL, 999.00, 'INR', 'captured', 'card', now(), '{}')
  ON CONFLICT (provider, provider_payment_id) DO UPDATE SET status = EXCLUDED.status;

  -- sync.ts recordInvoice (old): plain insert, random number, tax 0
  INSERT INTO invoices (account_id, subscription_id, payment_id, invoice_number, provider_invoice_id, amount, tax, total, currency, status, invoice_url, issued_at)
  SELECT '00000000-0000-0000-0000-0000000000a1', NULL, id, 'INV-202611-0LDC0DE1', NULL, 999.00, 0, 999.00, 'INR', 'paid', NULL, now()
  FROM payments WHERE provider_payment_id = 'pay_old_code';

  -- checkout / cancel routes (old): subscription writes are untouched by 043
  UPDATE subscriptions SET cancel_at_period_end = true WHERE provider_subscription_id = 'sub_legacy1';
  UPDATE subscriptions SET cancel_at_period_end = false WHERE provider_subscription_id = 'sub_legacy1';
  RAISE NOTICE 'ok  pre-043 application writes (webhook claim, payment upsert, legacy invoice insert, subscription update) still succeed';
END $$;
RESET ROLE;

-- =====================================================================
-- Uniqueness: invoice numbers and (financial year, sequence).
-- =====================================================================
DO $$
DECLARE blocked BOOLEAN;
BEGIN
  blocked := false;
  BEGIN
    INSERT INTO invoices (account_id, invoice_number, amount, total, status)
    VALUES ('00000000-0000-0000-0000-0000000000a1', 'INV-202601-AAAA1111', 1, 1, 'paid');
  EXCEPTION WHEN unique_violation THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL duplicate legacy invoice_number accepted'; END IF;

  blocked := false;
  BEGIN  -- same FY+sequence under a different number string
    INSERT INTO invoices (account_id, payment_id, invoice_number, financial_year, sequence_number, amount, gross_amount, discount_amount, tax, total, currency, status,
                          tax_treatment, place_of_supply_state_code, gst_rate, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
                          seller_snapshot, buyer_snapshot, line_items, source, issued_at)
    SELECT account_id, NULL, 'OTHERPREFIX/' || financial_year || '/' || sequence_number, financial_year, sequence_number, amount, gross_amount, discount_amount, tax, total, currency, 'issued',
           tax_treatment, place_of_supply_state_code, gst_rate, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
           seller_snapshot, buyer_snapshot, line_items, source, issued_at
    FROM invoices WHERE tax_treatment IS NOT NULL ORDER BY sequence_number LIMIT 1;
  EXCEPTION WHEN unique_violation THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL duplicate (financial_year, sequence_number) accepted'; END IF;

  blocked := false;
  BEGIN  -- exact duplicate of a new-style invoice number
    INSERT INTO invoices (account_id, invoice_number, amount, total, status)
    SELECT account_id, invoice_number, 1, 1, 'paid' FROM invoices WHERE tax_treatment IS NOT NULL LIMIT 1;
  EXCEPTION WHEN unique_violation THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL duplicate WACRM invoice_number accepted'; END IF;
  RAISE NOTICE 'ok  unique invoice_number and unique (financial_year, sequence_number)';
END $$;

-- =====================================================================
-- Financial year: IST, April–March, independent of the session zone.
-- =====================================================================
SET TIME ZONE 'America/Los_Angeles';
DO $$
BEGIN
  IF invoice_financial_year('2027-03-31 18:29:59+00') <> '26-27' THEN RAISE EXCEPTION 'FAIL 1s before IST midnight 1 Apr'; END IF;
  IF invoice_financial_year('2027-03-31 18:30:00+00') <> '27-28' THEN RAISE EXCEPTION 'FAIL IST midnight 1 Apr'; END IF;
  IF invoice_financial_year('2027-01-15 12:00:00+05:30') <> '26-27' THEN RAISE EXCEPTION 'FAIL January belongs to previous FY'; END IF;
  IF invoice_financial_year('2026-12-31 23:59:59+05:30') <> '26-27' THEN RAISE EXCEPTION 'FAIL calendar year end is mid-FY'; END IF;
  RAISE NOTICE 'ok  FY boundaries exact to the second in IST, with session TimeZone = America/Los_Angeles';
END $$;
SET TIME ZONE 'Pacific/Kiritimati';
DO $$
BEGIN
  IF invoice_financial_year('2027-03-31 18:29:59+00') <> '26-27' OR invoice_financial_year('2027-03-31 18:30:00+00') <> '27-28' THEN
    RAISE EXCEPTION 'FAIL FY depends on session timezone';
  END IF;
  RAISE NOTICE 'ok  same result with session TimeZone = Pacific/Kiritimati (UTC+14)';
END $$;
RESET TIME ZONE;

-- =====================================================================
-- Void → explicit reissue is possible; two LIVE invoices are not.
-- (10_assertions voided the invoice for payment bb01.)
-- =====================================================================
DO $$
DECLARE r JSONB; again JSONB; blocked BOOLEAN := false;
BEGIN
  r := test_issue('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000bb01');
  IF NOT (r->>'created')::boolean THEN RAISE EXCEPTION 'FAIL reissue after void refused'; END IF;
  again := test_issue('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000bb01');
  IF (again->>'created')::boolean THEN RAISE EXCEPTION 'FAIL second live invoice for one payment'; END IF;
  BEGIN  -- bypass the function: the partial unique index must still refuse a 2nd live invoice
    INSERT INTO invoices (account_id, payment_id, invoice_number, financial_year, sequence_number, amount, gross_amount, discount_amount, tax, total, currency, status,
                          tax_treatment, place_of_supply_state_code, gst_rate, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
                          seller_snapshot, buyer_snapshot, line_items, source, issued_at)
    SELECT account_id, payment_id, invoice_number || '-X', financial_year, sequence_number + 900000, amount, gross_amount, discount_amount, tax, total, currency, 'paid',
           tax_treatment, place_of_supply_state_code, gst_rate, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
           seller_snapshot, buyer_snapshot, line_items, source, issued_at
    FROM invoices WHERE id = (r->'invoice'->>'id')::uuid;
  EXCEPTION WHEN unique_violation THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL index allowed two live invoices for one payment'; END IF;
  RAISE NOTICE 'ok  void + reissue allowed (%), never two live invoices per payment', r->'invoice'->>'invoice_number';
END $$;

-- =====================================================================
-- Refund writes (what applyRefund() does) leave the invoice untouched.
-- =====================================================================
DO $$
DECLARE before_fp TEXT; after_fp TEXT;
BEGIN
  SELECT md5(string_agg(to_jsonb(i)::text, '|' ORDER BY id)) INTO before_fp
    FROM invoices i WHERE payment_id = '00000000-0000-0000-0000-00000000bb01';
  UPDATE payments SET amount_refunded = amount, refunded_at = now(), status = 'refunded'
    WHERE id = '00000000-0000-0000-0000-00000000bb01';
  SELECT md5(string_agg(to_jsonb(i)::text, '|' ORDER BY id)) INTO after_fp
    FROM invoices i WHERE payment_id = '00000000-0000-0000-0000-00000000bb01';
  IF before_fp IS DISTINCT FROM after_fp THEN RAISE EXCEPTION 'FAIL refund changed an invoice'; END IF;
  RAISE NOTICE 'ok  full refund of a payment leaves its invoices byte-identical';
END $$;
