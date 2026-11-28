-- Discounts reconcile at the DB boundary; accounts with financial
-- records can never be permanently deleted; soft deletion works.
-- Runs after 20_security.sql.

-- Helper: issue with explicit gross/discount and matching line item.
CREATE OR REPLACE FUNCTION test_issue_discounted(
  p_payment UUID, p_taxable NUMERIC, p_gross NUMERIC, p_discount NUMERIC,
  p_cgst NUMERIC, p_sgst NUMERIC, p_total NUMERIC, p_items JSONB DEFAULT NULL
) RETURNS JSONB LANGUAGE sql AS $$
  SELECT issue_invoice(
    '00000000-0000-0000-0000-0000000000a1', NULL, p_payment, 'INR', 'paid',
    'gst_intra_state', '27', 18,
    p_taxable, 9, p_cgst, 9, p_sgst, 0, 0, p_total,
    '{"invoice_prefix":"WACRM"}'::jsonb, '{"name":"Buyer"}'::jsonb,
    COALESCE(p_items, jsonb_build_array(jsonb_build_object(
      'description', 'Plan', 'quantity', 1,
      'unit_price', p_gross::text, 'gross_amount', p_gross::text,
      'discount_amount', p_discount::text, 'amount', p_taxable::text))),
    'manual', NULL, NULL, 'system', NULL, p_gross, p_discount
  );
$$;

-- =====================================================================
-- Discounts
-- =====================================================================
DO $$
DECLARE r JSONB; blocked BOOLEAN;
BEGIN
  -- Legacy rows: discount 0, gross NULL (no discounts ever existed).
  IF EXISTS (SELECT 1 FROM invoices WHERE tax_treatment IS NULL AND (discount_amount <> 0 OR gross_amount IS NOT NULL)) THEN
    RAISE EXCEPTION 'FAIL legacy discount/gross not 0/NULL';
  END IF;

  -- Default (no gross passed): gross = taxable, discount = 0.
  IF EXISTS (SELECT 1 FROM invoices WHERE tax_treatment IS NOT NULL AND (gross_amount <> amount OR discount_amount <> 0)) THEN
    RAISE EXCEPTION 'FAIL default invoices should have gross = taxable and zero discount';
  END IF;

  -- ₹2,499 list, ₹1,999 paid (values from src/lib/billing/tax.test.ts):
  -- gross 2117.80 − discount 423.73 = taxable 1694.07; + 152.47 + 152.46 = 1999.00
  r := test_issue_discounted(NULL, 1694.07, 2117.80, 423.73, 152.47, 152.46, 1999.00);
  IF NOT (r->>'created')::boolean
     OR (r->'invoice'->>'gross_amount')::numeric <> 2117.80
     OR (r->'invoice'->>'discount_amount')::numeric <> 423.73
     OR (r->'invoice'->>'amount')::numeric <> 1694.07
     OR (r->'invoice'->>'total')::numeric <> 1999.00 THEN
    RAISE EXCEPTION 'FAIL valid discounted invoice: %', r;
  END IF;

  -- gross − discount ≠ taxable
  blocked := false;
  BEGIN PERFORM test_issue_discounted(NULL, 1694.07, 2117.80, 423.72, 152.47, 152.46, 1999.00);
  EXCEPTION WHEN check_violation THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL gross − discount ≠ taxable accepted'; END IF;

  -- discount larger than gross
  blocked := false;
  BEGIN PERFORM test_issue_discounted(NULL, 1694.07, 1000.00, 1100.00, 152.47, 152.46, 1999.00);
  EXCEPTION WHEN check_violation THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL discount > gross accepted'; END IF;

  -- negative discount (gross below taxable)
  blocked := false;
  BEGIN PERFORM test_issue_discounted(NULL, 1694.07, 1600.00, -94.07, 152.47, 152.46, 1999.00);
  EXCEPTION WHEN check_violation THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL negative discount accepted'; END IF;

  -- line items that do not reconcile with the header
  blocked := false;
  BEGIN PERFORM test_issue_discounted(NULL, 1694.07, 2117.80, 423.73, 152.47, 152.46, 1999.00,
    '[{"description":"Plan","gross_amount":"2117.80","discount_amount":"0.00","amount":"2117.80"}]'::jsonb);
  EXCEPTION WHEN check_violation THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL line items disagreeing with header accepted'; END IF;

  blocked := false;
  BEGIN PERFORM test_issue_discounted(NULL, 1694.07, 2117.80, 423.73, 152.47, 152.46, 1999.00, '[]'::jsonb);
  EXCEPTION WHEN check_violation THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL empty line items accepted'; END IF;

  -- split across two lines that DO reconcile → accepted
  r := test_issue_discounted(NULL, 1694.07, 2117.80, 423.73, 152.47, 152.46, 1999.00,
    '[{"description":"Plan","gross_amount":"2000.00","discount_amount":"400.00","amount":"1600.00"},
      {"description":"Add-on","gross_amount":"117.80","discount_amount":"23.73","amount":"94.07"}]'::jsonb);
  IF NOT (r->>'created')::boolean THEN RAISE EXCEPTION 'FAIL reconciling multi-line invoice refused'; END IF;

  -- negative discount on ANY row, legacy shape included
  blocked := false;
  BEGIN
    INSERT INTO invoices (account_id, invoice_number, amount, total, status, discount_amount)
    VALUES ('00000000-0000-0000-0000-0000000000a1', 'INV-NEGDISC', 1, 1, 'paid', -1);
  EXCEPTION WHEN check_violation THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL negative discount on legacy-shape row accepted'; END IF;

  -- discount is frozen with the rest of an issued invoice
  blocked := false;
  BEGIN UPDATE invoices SET discount_amount = 0, gross_amount = amount WHERE id = (r->'invoice'->>'id')::uuid;
  EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL discount editable after issue'; END IF;

  RAISE NOTICE 'ok  discounts: gross − discount = taxable, taxable + GST = total, line items reconcile, all exact; frozen after issue';
END $$;

-- =====================================================================
-- Account deletion guard
-- =====================================================================
INSERT INTO accounts (id, name) VALUES
  ('00000000-0000-0000-0000-0000000000b1', 'Payment only Co'),
  ('00000000-0000-0000-0000-0000000000b2', 'Audit only Co'),
  ('00000000-0000-0000-0000-0000000000b3', 'Empty Co'),
  ('00000000-0000-0000-0000-0000000000b4', 'Abandoned checkout Co'),
  ('00000000-0000-0000-0000-0000000000b5', 'Invited user personal Co');
INSERT INTO payments (account_id, provider, provider_payment_id, amount, currency, status)
VALUES ('00000000-0000-0000-0000-0000000000b1', 'razorpay', 'pay_b1_failed', 999.00, 'INR', 'failed'),
       ('00000000-0000-0000-0000-0000000000b5', 'razorpay', 'pay_b5', 999.00, 'INR', 'captured');
INSERT INTO billing_audit_log (actor_type, action, entity_type, account_id)
VALUES ('system', 'test.event', 'account', '00000000-0000-0000-0000-0000000000b2');
INSERT INTO subscriptions (account_id, plan_id, status)
SELECT '00000000-0000-0000-0000-0000000000b4', id, 'incomplete' FROM plans WHERE slug = 'starter';

-- Same shape as redeem_invitation() (019): SECURITY DEFINER, owned by
-- postgres, called by an authenticated user, deletes an account.
CREATE OR REPLACE FUNCTION test_redeem_like_delete(p_account UUID) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN DELETE FROM accounts WHERE id = p_account; END; $$;
GRANT EXECUTE ON FUNCTION test_redeem_like_delete(UUID) TO authenticated;

DO $$
DECLARE blocked BOOLEAN; msg TEXT;
BEGIN
  blocked := false;
  BEGIN DELETE FROM accounts WHERE id = '00000000-0000-0000-0000-0000000000b1';
  EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL account with only a (failed) payment deleted'; END IF;

  blocked := false;
  BEGIN DELETE FROM accounts WHERE id = '00000000-0000-0000-0000-0000000000b2';
  EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL account with only audit rows deleted'; END IF;

  -- Not financial records: these still delete exactly as before 043.
  DELETE FROM accounts WHERE id = '00000000-0000-0000-0000-0000000000b3';
  DELETE FROM accounts WHERE id = '00000000-0000-0000-0000-0000000000b4';
  IF EXISTS (SELECT 1 FROM accounts WHERE id IN ('00000000-0000-0000-0000-0000000000b3', '00000000-0000-0000-0000-0000000000b4')) THEN
    RAISE EXCEPTION 'FAIL empty / abandoned-checkout account no longer deletable';
  END IF;
  IF EXISTS (SELECT 1 FROM subscriptions WHERE account_id = '00000000-0000-0000-0000-0000000000b4') THEN
    RAISE EXCEPTION 'FAIL abandoned subscription did not cascade';
  END IF;

  -- Bulk delete is all-or-nothing: one protected row aborts the statement.
  blocked := false;
  BEGIN DELETE FROM accounts WHERE id IN ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000b2');
  EXCEPTION WHEN raise_exception THEN blocked := true; GET STACKED DIAGNOSTICS msg = MESSAGE_TEXT; END;
  IF NOT blocked OR msg NOT LIKE '%cannot be permanently deleted; deactivate it instead%' THEN
    RAISE EXCEPTION 'FAIL bulk delete / message: %', msg;
  END IF;

  RAISE NOTICE 'ok  accounts with invoices, payments or audit rows are undeletable; empty and abandoned-checkout accounts still delete';
END $$;

-- redeem_invitation()-shaped call from an authenticated user.
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000a5e1', false) \g /dev/null
DO $$
DECLARE blocked BOOLEAN := false;
BEGIN
  BEGIN PERFORM test_redeem_like_delete('00000000-0000-0000-0000-0000000000b5');
  EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL SECURITY DEFINER delete path bypassed the guard'; END IF;
  RAISE NOTICE 'ok  redeem_invitation()-style SECURITY DEFINER delete of an account with a payment raises (no silent cascade)';
END $$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', false) \g /dev/null

-- =====================================================================
-- Soft deletion (account_deactivations)
-- =====================================================================
SET ROLE service_role;
INSERT INTO account_deactivations (account_id, reason)
VALUES ('00000000-0000-0000-0000-0000000000a1', 'Customer requested closure');
RESET ROLE;

DO $$
DECLARE blocked BOOLEAN := false;
BEGIN
  BEGIN INSERT INTO account_deactivations (account_id, reason) VALUES ('00000000-0000-0000-0000-0000000000a3', '  ');
  EXCEPTION WHEN check_violation THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL blank deactivation reason accepted'; END IF;

  blocked := false;
  BEGIN DELETE FROM accounts WHERE id = '00000000-0000-0000-0000-0000000000a1';
  EXCEPTION WHEN raise_exception THEN blocked := true; END;
  IF NOT blocked THEN RAISE EXCEPTION 'FAIL deactivated account with invoices became deletable'; END IF;
END $$;

SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000a5e1', false) \g /dev/null
DO $$
DECLARE n INT;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM account_deactivations WHERE account_id = '00000000-0000-0000-0000-0000000000a1') THEN
    RAISE EXCEPTION 'FAIL owner cannot see own deactivation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM invoices) THEN RAISE EXCEPTION 'FAIL deactivated account lost access to its invoices'; END IF;
  DELETE FROM account_deactivations; GET DIAGNOSTICS n = ROW_COUNT;
  IF n <> 0 THEN RAISE EXCEPTION 'FAIL owner reactivated themselves'; END IF;
  BEGIN
    INSERT INTO account_deactivations (account_id, reason) VALUES ('00000000-0000-0000-0000-0000000000a1', 'x');
    RAISE EXCEPTION 'FAIL owner wrote a deactivation';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'ok  deactivation: service-role only, visible to members, cannot be undone by the customer, invoices kept';
END $$;
SELECT set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000b5e1', false) \g /dev/null
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM account_deactivations) THEN RAISE EXCEPTION 'FAIL other account sees a1 deactivation'; END IF;
  RAISE NOTICE 'ok  deactivation rows isolated per account';
END $$;
RESET ROLE;
SELECT set_config('request.jwt.claim.sub', '', false) \g /dev/null
