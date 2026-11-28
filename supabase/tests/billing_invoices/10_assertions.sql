-- Single-session assertions for 043_billing_invoices.sql. Every check
-- RAISEs on failure; run with psql -v ON_ERROR_STOP=1.

-- Test helper: issue a valid intra-state GST invoice for ₹999.00
-- (taxable 846.61 + CGST 76.19 + SGST 76.20 — the split
-- src/lib/billing/tax.ts produces for 99900 paise at 18%).
CREATE OR REPLACE FUNCTION test_issue(p_account UUID, p_payment UUID)
RETURNS JSONB LANGUAGE sql AS $$
  SELECT issue_invoice(
    p_account, NULL, p_payment, 'INR', 'paid',
    'gst_intra_state', '27', 18,
    846.61, 9, 76.19, 9, 76.20, 0, 0, 999.00,
    '{"legal_name":"Test Seller","invoice_prefix":"WACRM"}'::jsonb,
    '{"name":"Buyer"}'::jsonb,
    '[{"description":"Plan","quantity":1,"unit_price":"846.61","gross_amount":"846.61","discount_amount":"0.00","amount":"846.61"}]'::jsonb,
    'webhook'
  );
$$;

-- ---------- legacy data untouched ----------
DO $$
DECLARE r RECORD;
BEGIN
  SELECT count(*) AS n,
         bool_and(tax_treatment IS NULL AND financial_year IS NULL AND sequence_number IS NULL) AS untouched,
         bool_and(tax = 0 AND total = amount AND status = 'paid') AS values_same
    INTO r FROM invoices WHERE invoice_number LIKE 'INV-%';
  IF r.n <> 3 OR NOT r.untouched OR NOT r.values_same THEN
    RAISE EXCEPTION 'FAIL legacy invoices were modified: %', r;
  END IF;
  RAISE NOTICE 'ok  legacy invoices untouched (including legacy duplicate-per-payment)';
END $$;

-- ---------- financial year boundaries (IST) ----------
DO $$
BEGIN
  IF invoice_financial_year('2026-03-31 23:59:59+05:30') <> '25-26' THEN RAISE EXCEPTION 'FAIL FY 31 Mar IST'; END IF;
  IF invoice_financial_year('2026-04-01 00:00:00+05:30') <> '26-27' THEN RAISE EXCEPTION 'FAIL FY 1 Apr IST'; END IF;
  -- 2026-03-31 19:00 UTC is already 1 Apr 00:30 IST.
  IF invoice_financial_year('2026-03-31 19:00:00+00') <> '26-27' THEN RAISE EXCEPTION 'FAIL FY UTC→IST rollover'; END IF;
  IF invoice_financial_year('2099-06-01 00:00:00+05:30') <> '99-00' THEN RAISE EXCEPTION 'FAIL FY century wrap'; END IF;
  RAISE NOTICE 'ok  financial year labels incl. IST rollover';
END $$;

-- ---------- issue + idempotency ----------
INSERT INTO payments (id, account_id, provider, provider_payment_id, amount, currency, status)
VALUES ('00000000-0000-0000-0000-00000000bb01', '00000000-0000-0000-0000-0000000000a1',
        'razorpay', 'pay_new1', 999.00, 'INR', 'captured');

DO $$
DECLARE a JSONB; b JSONB; fy TEXT := invoice_financial_year(now());
BEGIN
  a := test_issue('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000bb01');
  IF NOT (a->>'created')::boolean THEN RAISE EXCEPTION 'FAIL first issue not created'; END IF;
  IF a->'invoice'->>'invoice_number' <> 'WACRM/' || fy || '/00001' THEN
    RAISE EXCEPTION 'FAIL first number %', a->'invoice'->>'invoice_number';
  END IF;
  b := test_issue('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000bb01');
  IF (b->>'created')::boolean OR b->'invoice'->>'id' <> a->'invoice'->>'id' THEN
    RAISE EXCEPTION 'FAIL duplicate issue for same payment created a new invoice';
  END IF;
  RAISE NOTICE 'ok  issue_invoice numbering (%) and payment_id idempotency', a->'invoice'->>'invoice_number';
END $$;

-- A payment that already has LEGACY invoices is never re-invoiced.
DO $$
DECLARE r JSONB; before_seq INT;
BEGIN
  SELECT last_number INTO before_seq FROM invoice_sequences WHERE financial_year = invoice_financial_year(now());
  r := test_issue('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000aa01');
  IF (r->>'created')::boolean OR r->'invoice'->>'invoice_number' NOT LIKE 'INV-%' THEN
    RAISE EXCEPTION 'FAIL legacy-invoiced payment was re-invoiced: %', r;
  END IF;
  IF (SELECT last_number FROM invoice_sequences WHERE financial_year = invoice_financial_year(now())) <> before_seq THEN
    RAISE EXCEPTION 'FAIL sequence consumed by an idempotent no-op';
  END IF;
  RAISE NOTICE 'ok  legacy-invoiced payment is not reissued, no number consumed';
END $$;

-- ---------- arithmetic guard rolls back the number (no gaps) ----------
DO $$
DECLARE before_seq INT; after_seq INT; failed BOOLEAN := false;
BEGIN
  SELECT last_number INTO before_seq FROM invoice_sequences WHERE financial_year = invoice_financial_year(now());
  BEGIN
    -- taxable + tax = 999.01 ≠ total 999.00
    PERFORM issue_invoice(
      '00000000-0000-0000-0000-0000000000a1', NULL, NULL, 'INR', 'issued',
      'gst_intra_state', '27', 18, 846.62, 9, 76.19, 9, 76.20, 0, 0, 999.00,
      '{"invoice_prefix":"WACRM"}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'manual');
  EXCEPTION WHEN check_violation THEN failed := true;
  END;
  IF NOT failed THEN RAISE EXCEPTION 'FAIL inconsistent GST maths was accepted'; END IF;
  SELECT last_number INTO after_seq FROM invoice_sequences WHERE financial_year = invoice_financial_year(now());
  IF after_seq <> before_seq THEN RAISE EXCEPTION 'FAIL failed insert left a gap (% -> %)', before_seq, after_seq; END IF;

  failed := false;
  BEGIN  -- IGST on an intra-state invoice
    PERFORM issue_invoice(
      '00000000-0000-0000-0000-0000000000a1', NULL, NULL, 'INR', 'issued',
      'gst_intra_state', '27', 18, 846.61, 0, 0, 0, 0, 18, 152.39, 999.00,
      '{"invoice_prefix":"WACRM"}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'manual');
  EXCEPTION WHEN check_violation THEN failed := true;
  END;
  IF NOT failed THEN RAISE EXCEPTION 'FAIL IGST accepted on intra-state invoice'; END IF;

  failed := false;
  BEGIN  -- tax on a non-GST invoice
    PERFORM issue_invoice(
      '00000000-0000-0000-0000-0000000000a1', NULL, NULL, 'INR', 'issued',
      'non_gst', NULL, NULL, 846.61, 0, 0, 0, 0, 18, 152.39, 999.00,
      '{"invoice_prefix":"WACRM"}'::jsonb, '{}'::jsonb, '[]'::jsonb, 'manual');
  EXCEPTION WHEN check_violation THEN failed := true;
  END;
  IF NOT failed THEN RAISE EXCEPTION 'FAIL tax accepted on non-GST invoice'; END IF;
  RAISE NOTICE 'ok  DB rejects inconsistent GST maths and leaves no numbering gap';
END $$;

-- ---------- immutability ----------
DO $$
DECLARE v_id UUID; blocked BOOLEAN;
BEGIN
  SELECT id INTO v_id FROM invoices WHERE payment_id = '00000000-0000-0000-0000-00000000bb01';

  blocked := false; BEGIN UPDATE invoices SET total = 1 WHERE id = v_id; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL total editable on issued invoice'; END IF;

  blocked := false; BEGIN UPDATE invoices SET buyer_snapshot = '{"name":"x"}' WHERE id = v_id; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL buyer_snapshot editable'; END IF;

  blocked := false; BEGIN UPDATE invoices SET invoice_number = 'X' WHERE id = v_id; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL invoice_number editable'; END IF;

  blocked := false; BEGIN UPDATE invoices SET status = 'issued' WHERE id = v_id; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL paid -> issued allowed'; END IF;

  blocked := false; BEGIN UPDATE invoices SET status = 'void' WHERE id = v_id; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL void without reason allowed'; END IF;

  blocked := false; BEGIN DELETE FROM invoices WHERE id = v_id; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL issued invoice deletable'; END IF;

  -- Legacy invoices are frozen too.
  blocked := false; BEGIN UPDATE invoices SET amount = 1, total = 1 WHERE invoice_number = 'INV-202601-AAAA1111'; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL legacy invoice editable'; END IF;

  -- Allowed: pdf url.
  UPDATE invoices SET invoice_pdf_url = 'https://example.com/x.pdf' WHERE id = v_id;

  -- Allowed: void via void_invoice(), which audits.
  PERFORM void_invoice(v_id, 'Issued in error', NULL);
  IF (SELECT status FROM invoices WHERE id = v_id) <> 'void' THEN RAISE EXCEPTION 'FAIL void_invoice'; END IF;

  blocked := false; BEGIN UPDATE invoices SET status = 'paid', voided_at = NULL, void_reason = NULL WHERE id = v_id; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL un-void allowed'; END IF;

  blocked := false; BEGIN PERFORM void_invoice(v_id, '  ', NULL); EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL void_invoice accepted a blank reason'; END IF;

  RAISE NOTICE 'ok  issued and legacy invoices immutable; void is audited and final';
END $$;

-- ---------- audit log ----------
DO $$
DECLARE blocked BOOLEAN;
BEGIN
  IF (SELECT count(*) FROM billing_audit_log WHERE action = 'invoice.issued') < 1 THEN RAISE EXCEPTION 'FAIL no issue audit'; END IF;
  IF (SELECT count(*) FROM billing_audit_log WHERE action = 'invoice.voided' AND reason = 'Issued in error') <> 1 THEN RAISE EXCEPTION 'FAIL no void audit'; END IF;
  blocked := false; BEGIN UPDATE billing_audit_log SET reason = 'x'; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL audit log updatable'; END IF;
  blocked := false; BEGIN DELETE FROM billing_audit_log; EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL audit log deletable'; END IF;
  RAISE NOTICE 'ok  audit log written and append-only';
END $$;

-- ---------- privileges ----------
DO $$
DECLARE sig TEXT := 'public.issue_invoice(uuid,uuid,uuid,text,text,text,text,numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric,numeric,jsonb,jsonb,jsonb,text,uuid,text,text,text,numeric,numeric)';
BEGIN
  IF has_function_privilege('anon', sig, 'EXECUTE') THEN RAISE EXCEPTION 'FAIL anon can issue invoices'; END IF;
  IF has_function_privilege('authenticated', sig, 'EXECUTE') THEN RAISE EXCEPTION 'FAIL authenticated can issue invoices'; END IF;
  IF has_function_privilege('authenticated', 'public.void_invoice(uuid,text,uuid)', 'EXECUTE') THEN RAISE EXCEPTION 'FAIL authenticated can void'; END IF;
  IF NOT has_function_privilege('service_role', sig, 'EXECUTE') THEN RAISE EXCEPTION 'FAIL service_role cannot issue'; END IF;
  RAISE NOTICE 'ok  only service_role may execute issue_invoice/void_invoice';
END $$;

-- ---------- refund column guard ----------
DO $$
DECLARE blocked BOOLEAN := false;
BEGIN
  BEGIN UPDATE payments SET amount_refunded = amount + 1 WHERE provider_payment_id = 'pay_new1'; EXCEPTION WHEN check_violation THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL over-refund accepted'; END IF;
  UPDATE payments SET amount_refunded = 100.00, refunded_at = now() WHERE provider_payment_id = 'pay_new1';
  RAISE NOTICE 'ok  payments.amount_refunded bounded by amount';
END $$;

-- ---------- account with invoices cannot be deleted (043 guard) ----------
DO $$
DECLARE blocked BOOLEAN := false;
BEGIN
  INSERT INTO payments (id, account_id, provider, provider_payment_id, amount, currency, status)
  VALUES ('00000000-0000-0000-0000-00000000cc01', '00000000-0000-0000-0000-0000000000a2', 'razorpay', 'pay_doomed', 999.00, 'INR', 'captured');
  PERFORM test_issue('00000000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-00000000cc01');
  BEGIN
    DELETE FROM accounts WHERE id = '00000000-0000-0000-0000-0000000000a2';
  EXCEPTION WHEN raise_exception THEN blocked := true;
  END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL account with invoices was deleted'; END IF;
  IF NOT EXISTS (SELECT 1 FROM invoices WHERE account_id = '00000000-0000-0000-0000-0000000000a2') THEN
    RAISE EXCEPTION 'FAIL invoices lost';
  END IF;
  RAISE NOTICE 'ok  account with invoices cannot be deleted; its invoices remain';
END $$;

-- ---------- 6-digit sequence is not truncated ----------
DO $$
DECLARE r JSONB; fy TEXT := invoice_financial_year(now()); saved INT;
BEGIN
  SELECT last_number INTO saved FROM invoice_sequences WHERE financial_year = fy;
  BEGIN
    UPDATE invoice_sequences SET last_number = 99999 WHERE financial_year = fy;
    r := test_issue('00000000-0000-0000-0000-0000000000a1', NULL);
    IF r->'invoice'->>'invoice_number' <> 'WACRM/' || fy || '/100000' THEN
      RAISE EXCEPTION 'FAIL 6-digit number %', r->'invoice'->>'invoice_number';
    END IF;
    RAISE EXCEPTION 'rollback-sentinel';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'rollback-sentinel' THEN RAISE; END IF;
  END;
  IF (SELECT last_number FROM invoice_sequences WHERE financial_year = fy) <> saved THEN
    RAISE EXCEPTION 'FAIL sentinel rollback';
  END IF;
  RAISE NOTICE 'ok  sequence past 99999 renders 6 digits (no lpad truncation)';
END $$;
