-- ============================================================
-- 043_billing_invoices.sql — GST invoicing, refunds, audit trail,
-- and webhook retry bookkeeping on top of 040_saas_billing.sql.
--
-- Purely ADDITIVE. Nothing here rewrites, renumbers, or deletes a
-- historical row:
--   - Existing invoices (random `INV-YYYYMM-XXXXXXXX` numbers) keep
--     every value they have. The new columns are NULL on them, and
--     `tax_treatment IS NULL` is how the app tells "legacy" apart.
--   - The new invoice-number sequence only ever feeds NEW invoices.
--
-- New objects
--   platform_billing_settings — the SELLER (platform operator): legal
--                               name, GSTIN, address/state, SAC, rate,
--                               invoice prefix. Single row.
--   invoice_sequences         — one counter per Indian financial year
--                               (Apr–Mar, IST) → WACRM/26-27/00001
--   billing_audit_log         — append-only trail for manual invoices,
--                               voids, settings changes, refunds
--   issue_invoice()           — the ONLY way a new-style invoice is
--                               created: allocates the number and
--                               inserts the row + audit entry in ONE
--                               transaction (no gaps, no duplicates)
--   void_invoice()            — status → void, with reason + audit
--   enforce_invoice_immutability trigger — issued invoices are frozen
--   invoice_line_items_sum()  — lets CHECKs reconcile line items with
--                               the header (gross, discount, taxable)
--   prevent_account_delete_with_financial_records trigger — accounts
--                               with invoices/payments/audit rows can
--                               never be permanently deleted
--   account_deactivations     — soft deletion instead (service role)
--
-- Changed columns on existing tables (all ADD COLUMN, defaults only):
--   invoices         + gross_amount, discount_amount (0), GST breakdown,
--                      snapshots, numbering, provenance, void metadata
--   billing_details  + city, state, state_code, pincode, country ('IN')
--   payments         + amount_refunded (0), refunded_at
--   billing_webhook_events + attempts (1), last_error, last_attempt_at
--
-- Same conventions as every prior migration: idempotent, re-runnable
-- (IF NOT EXISTS / DROP … IF EXISTS / CREATE OR REPLACE).
--
-- WHY THE MONEY MATHS IS NOT IN SQL
-- The GST split (inclusive back-calculation, paisa rounding, CGST/SGST
-- vs IGST) lives in src/lib/billing/tax.ts, which is pure and unit
-- tested. issue_invoice() is executable by service_role ONLY (never
-- anon/authenticated — see the REVOKEs at the bottom), and the CHECK
-- constraint `invoices_gst_consistency` below re-verifies the
-- arithmetic at the database boundary, so a buggy caller can't store
-- an invoice whose components don't add up.
-- ============================================================

-- ============================================================
-- 1. PLATFORM_BILLING_SETTINGS — seller details (single row)
-- ============================================================
CREATE TABLE IF NOT EXISTS platform_billing_settings (
  -- Single-row table: the PK can only ever be `true`.
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  legal_name TEXT,
  trade_name TEXT,
  gst_registered BOOLEAN NOT NULL DEFAULT false,
  gstin TEXT,
  pan TEXT,
  address_line1 TEXT,
  address_line2 TEXT,
  city TEXT,
  state TEXT,
  -- Two-digit GST state code (e.g. '27' Maharashtra). Drives
  -- intra-state (CGST+SGST) vs inter-state (IGST).
  state_code TEXT,
  pincode TEXT,
  country TEXT NOT NULL DEFAULT 'IN',
  email TEXT,
  phone TEXT,
  -- Services Accounting Code printed on GST invoices. No default —
  -- the operator must supply the code that applies to their supply.
  sac_code TEXT,
  -- Applied only when gst_registered = true.
  gst_rate NUMERIC(5,2) NOT NULL DEFAULT 18.00,
  invoice_prefix TEXT NOT NULL DEFAULT 'WACRM',
  -- Letter of Undertaking ARN, for zero-rated exports. Only used by
  -- MANUAL invoices an admin explicitly marks export_lut — never
  -- inferred automatically (see src/lib/billing/tax.ts).
  lut_arn TEXT,
  invoice_footer TEXT,
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT platform_billing_settings_state_code_format
    CHECK (state_code IS NULL OR state_code ~ '^[0-9]{2}$'),
  CONSTRAINT platform_billing_settings_gstin_format
    CHECK (gstin IS NULL OR gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  CONSTRAINT platform_billing_settings_gst_rate_range
    CHECK (gst_rate >= 0 AND gst_rate <= 28),
  CONSTRAINT platform_billing_settings_prefix_format
    CHECK (invoice_prefix ~ '^[A-Z0-9-]{1,10}$'),
  CONSTRAINT platform_billing_settings_registered_has_gstin
    CHECK (NOT gst_registered OR gstin IS NOT NULL)
);

ALTER TABLE platform_billing_settings ENABLE ROW LEVEL SECURITY;
-- No policies: service role only. Read/written by platform-admin-gated
-- API routes; customers see the seller details only via the immutable
-- seller_snapshot on their own invoices.

DROP TRIGGER IF EXISTS set_updated_at ON platform_billing_settings;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON platform_billing_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 2. INVOICE_SEQUENCES — gapless counter per financial year
-- ============================================================
CREATE TABLE IF NOT EXISTS invoice_sequences (
  -- 'YY-YY', e.g. '26-27' for 1 Apr 2026 – 31 Mar 2027 (IST).
  financial_year TEXT PRIMARY KEY CHECK (financial_year ~ '^[0-9]{2}-[0-9]{2}$'),
  last_number INTEGER NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE invoice_sequences ENABLE ROW LEVEL SECURITY;
-- No policies: service role only.

-- Indian financial year label for a timestamp, evaluated in IST.
CREATE OR REPLACE FUNCTION invoice_financial_year(p_at TIMESTAMPTZ)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT lpad((y % 100)::text, 2, '0') || '-' || lpad(((y + 1) % 100)::text, 2, '0')
  FROM (
    SELECT CASE
      WHEN extract(month FROM (p_at AT TIME ZONE 'Asia/Kolkata')) >= 4
        THEN extract(year FROM (p_at AT TIME ZONE 'Asia/Kolkata'))::int
      ELSE extract(year FROM (p_at AT TIME ZONE 'Asia/Kolkata'))::int - 1
    END AS y
  ) fy;
$$;

-- ============================================================
-- 3. INVOICES — GST breakdown, snapshots, provenance, void metadata
-- ============================================================
-- Column semantics for NEW invoices (tax_treatment IS NOT NULL):
--   amount = taxable value, tax = cgst+sgst+igst, total = amount+tax
--   (= the captured Razorpay amount, since plan prices are
--   GST-inclusive). Legacy rows already satisfy amount+tax = total
--   with tax = 0, so the existing columns keep one consistent meaning.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tax_treatment TEXT;
-- Discounts (no coupon feature yet — discount is always 0 today).
-- Both in TAXABLE-VALUE terms (excl. GST), the way a GST invoice shows
-- them:  gross_amount − discount_amount = amount (taxable value)
--        amount + tax                   = total  (= captured amount)
-- gross_amount is NULL on legacy rows; discount_amount defaults to 0
-- (true for every legacy row — no discounts ever existed).
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gross_amount NUMERIC(12,2);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS financial_year TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sequence_number INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS place_of_supply_state_code TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gst_rate NUMERIC(5,2);
-- Half-rates (CGST/SGST = rate / 2) can need 3 decimals (e.g. 0.25%
-- → 0.125%), so they get one more digit than gst_rate.
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cgst_rate NUMERIC(6,3);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cgst_amount NUMERIC(12,2);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sgst_rate NUMERIC(6,3);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS sgst_amount NUMERIC(12,2);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS igst_rate NUMERIC(5,2);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS igst_amount NUMERIC(12,2);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS seller_snapshot JSONB;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS buyer_snapshot JSONB;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS line_items JSONB;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS notes TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS void_reason TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS voided_by UUID REFERENCES auth.users(id) ON DELETE SET NULL;

ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_tax_treatment_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_tax_treatment_check
  CHECK (tax_treatment IS NULL OR tax_treatment IN
    ('gst_intra_state', 'gst_inter_state', 'non_gst', 'export_lut'));

ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_source_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_source_check
  CHECK (source IS NULL OR source IN ('webhook', 'manual', 'backfill'));

ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_discount_non_negative;
ALTER TABLE invoices ADD CONSTRAINT invoices_discount_non_negative
  CHECK (discount_amount >= 0);

-- Sum one numeric field across an invoice's line_items array. Used by
-- the CHECK below so the stored line items must reconcile EXACTLY
-- with the header (gross, discount, taxable). IMMUTABLE: depends only
-- on its arguments. A non-array yields 0 (→ the CHECK fails).
CREATE OR REPLACE FUNCTION invoice_line_items_sum(p_items JSONB, p_field TEXT)
RETURNS NUMERIC
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT COALESCE(sum((e ->> p_field)::numeric), 0)
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(p_items) = 'array' THEN p_items ELSE '[]'::jsonb END
  ) AS e;
$$;

-- Arithmetic + completeness guard for every NEW invoice. Only
-- constrains rows with tax_treatment set, so legacy rows (all new
-- columns NULL) pass untouched — validating it never fails on
-- historical data. Every equality is EXACT (NUMERIC(12,2), no
-- tolerance): rounding is resolved before insert by assigning the
-- residual paisa (tax = total − taxable; SGST = tax − CGST;
-- discount = gross − taxable), so the parts always add up.
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_gst_consistency;
ALTER TABLE invoices ADD CONSTRAINT invoices_gst_consistency CHECK (
  tax_treatment IS NULL OR (
    financial_year IS NOT NULL
    AND sequence_number IS NOT NULL
    AND seller_snapshot IS NOT NULL
    AND buyer_snapshot IS NOT NULL
    AND line_items IS NOT NULL
    AND source IS NOT NULL
    AND cgst_amount IS NOT NULL AND sgst_amount IS NOT NULL AND igst_amount IS NOT NULL
    AND amount >= 0 AND cgst_amount >= 0 AND sgst_amount >= 0 AND igst_amount >= 0
    -- original price − discount = taxable value
    AND gross_amount IS NOT NULL
    AND discount_amount <= gross_amount
    AND amount = gross_amount - discount_amount
    -- line items reconcile with the header, field by field
    AND CASE WHEN jsonb_typeof(line_items) = 'array' THEN jsonb_array_length(line_items) >= 1 ELSE false END
    AND invoice_line_items_sum(line_items, 'gross_amount') = gross_amount
    AND invoice_line_items_sum(line_items, 'discount_amount') = discount_amount
    AND invoice_line_items_sum(line_items, 'amount') = amount
    -- taxable value + GST = final payable
    AND tax = cgst_amount + sgst_amount + igst_amount
    AND total = amount + tax
    AND (
      (tax_treatment = 'gst_intra_state' AND igst_amount = 0)
      OR (tax_treatment = 'gst_inter_state' AND cgst_amount = 0 AND sgst_amount = 0)
      OR (tax_treatment IN ('non_gst', 'export_lut') AND tax = 0)
    )
  )
);

-- Rates ↔ amounts, with explicit rounding tolerance. The constraint
-- above proves the parts ADD UP exactly; this one proves each part is
-- the RIGHT SIZE for its rate. Bounds follow from the algorithm in
-- src/lib/billing/tax.ts (all amounts rounded half-up to the paisa):
--   taxable = round(total / (1 + r))       → |taxable·(1+r) − total| ≤ ₹0.005·(1+r) ≤ ₹0.01
--   CGST    = round(taxable · r/2)          → |CGST − taxable·r/2| ≤ ₹0.005       (≤ 0.01)
--   SGST    = tax − CGST (takes odd paisa)  → |SGST − taxable·r/2| ≤ ₹0.0109      (≤ 0.02)
--   IGST    = tax                           → |IGST − taxable·r|   ≤ ₹0.0059      (≤ 0.01)
-- `amount` is the taxable value AFTER any discount, so a discount
-- needs no special case here: GST is always computed on amount.
ALTER TABLE invoices DROP CONSTRAINT IF EXISTS invoices_gst_rate_consistency;
ALTER TABLE invoices ADD CONSTRAINT invoices_gst_rate_consistency CHECK (
  tax_treatment IS NULL
  OR (
    tax_treatment = 'gst_intra_state'
    AND gst_rate IS NOT NULL AND gst_rate >= 0
    AND cgst_rate = gst_rate / 2 AND sgst_rate = gst_rate / 2 AND COALESCE(igst_rate, 0) = 0
    AND abs(amount * (1 + gst_rate / 100) - total) <= 0.01
    AND abs(cgst_amount - amount * cgst_rate / 100) <= 0.01
    AND abs(sgst_amount - amount * sgst_rate / 100) <= 0.02
  )
  OR (
    tax_treatment = 'gst_inter_state'
    AND gst_rate IS NOT NULL AND gst_rate >= 0
    AND igst_rate = gst_rate AND COALESCE(cgst_rate, 0) = 0 AND COALESCE(sgst_rate, 0) = 0
    AND abs(amount * (1 + gst_rate / 100) - total) <= 0.01
    AND abs(igst_amount - amount * igst_rate / 100) <= 0.01
  )
  OR (
    tax_treatment IN ('non_gst', 'export_lut')
    AND COALESCE(gst_rate, 0) = 0
    AND COALESCE(cgst_rate, 0) = 0 AND COALESCE(sgst_rate, 0) = 0 AND COALESCE(igst_rate, 0) = 0
    AND amount = total
  )
);

-- One number per (financial year, sequence) — legacy rows are NULL
-- on both and so never collide.
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_fy_sequence
  ON invoices(financial_year, sequence_number);

-- payment_id idempotency for NEW invoices: at most one LIVE (non-void)
-- new-style invoice per payment. Deliberately partial:
--   - legacy rows excluded: the pre-043 webhook could insert two
--     legacy invoices for one payment (subscription.activated +
--     subscription.charged both carrying it); a full unique index
--     would fail to build on that data, and we must not "fix" it by
--     deleting historical invoices.
--   - void rows excluded: the correction path for a wrong invoice is
--     void + reissue, which needs a second row for the same payment.
--     The automatic paths (webhook, backfill) still never reissue
--     after a void — src/lib/billing/invoices.ts treats ANY invoice,
--     void or legacy, as "already invoiced".
-- issue_invoice() also checks for a live invoice (legacy included)
-- under an advisory lock; this index is the backstop.
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_payment_id_new
  ON invoices(payment_id)
  WHERE tax_treatment IS NOT NULL AND status <> 'void';

CREATE INDEX IF NOT EXISTS idx_invoices_payment ON invoices(payment_id);
CREATE INDEX IF NOT EXISTS idx_invoices_issued_at ON invoices(issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);

-- Surface (never modify) any legacy duplicates so the operator knows.
DO $$
DECLARE
  v_dupes INTEGER;
BEGIN
  SELECT count(*) INTO v_dupes FROM (
    SELECT payment_id FROM invoices
    WHERE payment_id IS NOT NULL
    GROUP BY payment_id HAVING count(*) > 1
  ) d;
  IF v_dupes > 0 THEN
    RAISE NOTICE '043: % payment(s) have more than one legacy invoice. Left unchanged; review in /admin/billing/invoices.', v_dupes;
  END IF;
END
$$;

-- ------------------------------------------------------------
-- Immutability. Once an invoice leaves 'draft' (every invoice this
-- app creates is born 'issued' or 'paid'), only these may change:
--   status (forward-only transitions below), void metadata (once),
--   invoice_url / invoice_pdf_url, and subscription_id / payment_id
--   being set to NULL by their FKs' ON DELETE SET NULL.
-- Applies to legacy invoices too — they are equally historical.
-- DELETE of a non-draft invoice is refused with NO exceptions — not
-- even via an FK cascade: deleting the owning account is itself
-- blocked while invoices exist (prevent_account_delete_with_
-- financial_records, section 8 below).
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION enforce_invoice_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_mutable CONSTANT TEXT[] := ARRAY[
    'status', 'voided_at', 'void_reason', 'voided_by',
    'invoice_url', 'invoice_pdf_url', 'subscription_id', 'payment_id'
  ];
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'draft' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'invoice % is issued and cannot be deleted — void it instead', OLD.invoice_number
      USING ERRCODE = 'P0001';
  END IF;

  IF OLD.status = 'draft' THEN
    RETURN NEW;
  END IF;

  IF (to_jsonb(NEW) - v_mutable) IS DISTINCT FROM (to_jsonb(OLD) - v_mutable) THEN
    RAISE EXCEPTION 'invoice % is issued and immutable', OLD.invoice_number
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.subscription_id IS DISTINCT FROM OLD.subscription_id AND NEW.subscription_id IS NOT NULL THEN
    RAISE EXCEPTION 'invoice % subscription link is immutable', OLD.invoice_number USING ERRCODE = 'P0001';
  END IF;
  IF NEW.payment_id IS DISTINCT FROM OLD.payment_id AND NEW.payment_id IS NOT NULL THEN
    RAISE EXCEPTION 'invoice % payment link is immutable', OLD.invoice_number USING ERRCODE = 'P0001';
  END IF;

  IF OLD.status = 'void' THEN
    IF NEW.status <> 'void'
       OR NEW.voided_at IS DISTINCT FROM OLD.voided_at
       OR NEW.void_reason IS DISTINCT FROM OLD.void_reason
       OR NEW.voided_by IS DISTINCT FROM OLD.voided_by THEN
      RAISE EXCEPTION 'invoice % is void and final', OLD.invoice_number USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NOT (
      (OLD.status = 'issued' AND NEW.status IN ('paid', 'void', 'uncollectible'))
      OR (OLD.status = 'paid' AND NEW.status = 'void')
      OR (OLD.status = 'uncollectible' AND NEW.status IN ('paid', 'void'))
    ) THEN
      RAISE EXCEPTION 'invoice % cannot move from % to %', OLD.invoice_number, OLD.status, NEW.status
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF NEW.status = 'void' THEN
    IF NEW.voided_at IS NULL OR NEW.void_reason IS NULL OR btrim(NEW.void_reason) = '' THEN
      RAISE EXCEPTION 'voiding invoice % requires voided_at and a reason', OLD.invoice_number
        USING ERRCODE = 'P0001';
    END IF;
  ELSIF NEW.voided_at IS NOT NULL OR NEW.void_reason IS NOT NULL OR NEW.voided_by IS NOT NULL THEN
    RAISE EXCEPTION 'void metadata is only allowed on a void invoice' USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_invoice_immutability ON invoices;
CREATE TRIGGER enforce_invoice_immutability
  BEFORE UPDATE OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION enforce_invoice_immutability();

-- ============================================================
-- 4. BILLING_DETAILS — structured buyer address for place of supply
-- ============================================================
-- billing_address (040) stays as the free-text street address.
ALTER TABLE billing_details ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE billing_details ADD COLUMN IF NOT EXISTS state TEXT;
ALTER TABLE billing_details ADD COLUMN IF NOT EXISTS state_code TEXT;
ALTER TABLE billing_details ADD COLUMN IF NOT EXISTS pincode TEXT;
ALTER TABLE billing_details ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'IN';

ALTER TABLE billing_details DROP CONSTRAINT IF EXISTS billing_details_state_code_format;
ALTER TABLE billing_details ADD CONSTRAINT billing_details_state_code_format
  CHECK (state_code IS NULL OR state_code ~ '^[0-9]{2}$');
-- No DB-level GSTIN CHECK here: existing rows hold free text entered
-- before validation existed, and a constraint would block those
-- companies from saving ANY other field. PUT /api/billing/details
-- validates the format (src/lib/billing/gstin.ts) on write instead.

-- ============================================================
-- 5. PAYMENTS — refund tracking
-- ============================================================
-- status stays on the 040 CHECK set. 'refunded' = fully refunded;
-- a partial refund keeps 'captured' with amount_refunded > 0. The
-- UI derives "pending" from created/authorized.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS amount_refunded NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS refunded_at TIMESTAMPTZ;

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amount_refunded_range;
ALTER TABLE payments ADD CONSTRAINT payments_amount_refunded_range
  CHECK (amount_refunded >= 0 AND amount_refunded <= amount);

-- ============================================================
-- 6. BILLING_WEBHOOK_EVENTS — retry bookkeeping (G3)
-- ============================================================
-- processed_at IS NULL now means "claimed but not yet successfully
-- processed" and is retried on the provider's next delivery, up to a
-- cap (src/app/api/webhooks/razorpay/route.ts), after which the event
-- is closed with last_error set rather than failing for 24h and
-- getting the webhook disabled by Razorpay.
ALTER TABLE billing_webhook_events ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 1;
ALTER TABLE billing_webhook_events ADD COLUMN IF NOT EXISTS last_error TEXT;
ALTER TABLE billing_webhook_events ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;

-- ============================================================
-- 7. BILLING_AUDIT_LOG — append-only
-- ============================================================
CREATE TABLE IF NOT EXISTS billing_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_user_id UUID,          -- no FK: the trail must outlive the user
  actor_type TEXT NOT NULL CHECK (actor_type IN ('platform_admin', 'system', 'webhook')),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  account_id UUID,             -- no FK: the trail must outlive the account
  before JSONB,
  after JSONB,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_billing_audit_entity ON billing_audit_log(entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_billing_audit_account ON billing_audit_log(account_id);
CREATE INDEX IF NOT EXISTS idx_billing_audit_created ON billing_audit_log(created_at DESC);

ALTER TABLE billing_audit_log ENABLE ROW LEVEL SECURITY;
-- No policies: service role only (platform-admin API routes).

CREATE OR REPLACE FUNCTION billing_audit_log_append_only()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'billing_audit_log is append-only' USING ERRCODE = 'P0001';
END;
$$;

DROP TRIGGER IF EXISTS billing_audit_log_append_only ON billing_audit_log;
CREATE TRIGGER billing_audit_log_append_only
  BEFORE UPDATE OR DELETE ON billing_audit_log
  FOR EACH ROW EXECUTE FUNCTION billing_audit_log_append_only();

-- ============================================================
-- 8. ACCOUNTS — no permanent deletion while financial records exist
-- ============================================================
-- Every billing table cascades from accounts (040: ON DELETE
-- CASCADE). Without this guard, deleting an account would silently
-- erase its invoices, payments and their Razorpay ids — statutory
-- records (GST: retain 72 months). Invoices are also delete-proof on
-- their own (trigger above), so a cascade would fail anyway; this
-- guard fails FIRST, with a clear message, before any cascade runs.
--
-- Blocked when the account has ANY invoice, payment, or billing audit
-- row. Accounts with none (e.g. the empty personal account that
-- redeem_invitation() in 019 deletes) are unaffected.
--
-- Alternative to deletion: account_deactivations (below).
CREATE OR REPLACE FUNCTION prevent_account_delete_with_financial_records()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER   -- must see every row regardless of the caller's RLS
SET search_path = public
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM invoices WHERE account_id = OLD.id)
     OR EXISTS (SELECT 1 FROM payments WHERE account_id = OLD.id)
     OR EXISTS (SELECT 1 FROM billing_audit_log WHERE account_id = OLD.id) THEN
    RAISE EXCEPTION 'account % has invoices, payments or billing audit records and cannot be permanently deleted; deactivate it instead', OLD.id
      USING ERRCODE = 'P0001',
            HINT = 'Insert a row into account_deactivations (service role) to soft-delete the account.';
  END IF;
  RETURN OLD;
END;
$$;

ALTER FUNCTION prevent_account_delete_with_financial_records() OWNER TO postgres;

DROP TRIGGER IF EXISTS prevent_account_delete_with_financial_records ON accounts;
CREATE TRIGGER prevent_account_delete_with_financial_records
  BEFORE DELETE ON accounts
  FOR EACH ROW EXECUTE FUNCTION prevent_account_delete_with_financial_records();

-- Soft deletion / deactivation. A separate platform-owned table, NOT a
-- column on accounts: the existing accounts_update RLS policy (017)
-- lets an account owner update their accounts row, and RLS cannot
-- restrict individual columns — so a column there would let a
-- customer reactivate themselves. Here, only the service role writes.
-- Reactivation = delete the row (service role, audited by the app).
-- NOTE: 043 only RECORDS deactivation; blocking a deactivated
-- account's access is application logic, not part of this migration.
CREATE TABLE IF NOT EXISTS account_deactivations (
  account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  deactivated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
  deactivated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL
);

ALTER TABLE account_deactivations ENABLE ROW LEVEL SECURITY;

-- Members may see that their own account is deactivated (so the app
-- can explain it); nobody but the service role may write.
DROP POLICY IF EXISTS account_deactivations_select ON account_deactivations;
CREATE POLICY account_deactivations_select ON account_deactivations FOR SELECT
  USING (is_account_member(account_id));

-- ============================================================
-- 9. issue_invoice() — number allocation + insert + audit, atomically
-- ============================================================
-- Concurrency:
--   - Different payments: the INSERT … ON CONFLICT DO UPDATE on the
--     financial-year row takes a row lock held until COMMIT, so
--     allocations serialise and each caller reads the previous
--     caller's committed value. Allocation and the invoice INSERT
--     share one transaction, so a failed insert rolls the counter
--     back too → numbers are unique AND gapless.
--   - Two callers creating the FIRST row of a new financial year race
--     on the primary key; ON CONFLICT turns the loser into the
--     increment branch (no unique_violation).
--   - Same payment twice (webhook retry racing a backfill): an
--     advisory lock keyed on the payment id serialises them; the
--     second caller finds the first's invoice and returns it with
--     created = false. The partial unique index is the backstop.
-- The invoice is dated by now() — the transaction start — never by a
-- caller-supplied timestamp, so a caller cannot backdate an invoice
-- into a different financial year.
-- Returns {"created": bool, "invoice": <row>}.
CREATE OR REPLACE FUNCTION issue_invoice(
  p_account_id UUID,
  p_subscription_id UUID,
  p_payment_id UUID,
  p_currency TEXT,
  p_status TEXT,
  p_tax_treatment TEXT,
  p_place_of_supply_state_code TEXT,
  p_gst_rate NUMERIC,
  p_taxable_amount NUMERIC,
  p_cgst_rate NUMERIC,
  p_cgst_amount NUMERIC,
  p_sgst_rate NUMERIC,
  p_sgst_amount NUMERIC,
  p_igst_rate NUMERIC,
  p_igst_amount NUMERIC,
  p_total NUMERIC,
  p_seller_snapshot JSONB,
  p_buyer_snapshot JSONB,
  p_line_items JSONB,
  p_source TEXT,
  p_created_by UUID DEFAULT NULL,
  p_notes TEXT DEFAULT NULL,
  p_actor_type TEXT DEFAULT 'system',
  p_audit_reason TEXT DEFAULT NULL,
  -- Pre-discount value (taxable terms). NULL = no discount (= taxable).
  p_gross_amount NUMERIC DEFAULT NULL,
  p_discount_amount NUMERIC DEFAULT 0
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_existing invoices;
  v_row invoices;
  v_now TIMESTAMPTZ := now();
  v_fy TEXT;
  v_seq INTEGER;
  v_prefix TEXT;
BEGIN
  IF p_status NOT IN ('issued', 'paid') THEN
    RAISE EXCEPTION 'issue_invoice: status must be issued or paid, got %', p_status;
  END IF;

  IF p_payment_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('wacrm:invoice:payment:' || p_payment_id::text, 0));
    -- Any LIVE invoice for this payment — legacy or new — wins. A void
    -- one does not block an explicit reissue (see the index comment).
    SELECT * INTO v_existing FROM invoices
      WHERE payment_id = p_payment_id AND status <> 'void'
      ORDER BY created_at
      LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object('created', false, 'invoice', to_jsonb(v_existing));
    END IF;
  END IF;

  v_prefix := COALESCE(p_seller_snapshot->>'invoice_prefix', 'WACRM');
  IF v_prefix !~ '^[A-Z0-9-]{1,10}$' THEN
    RAISE EXCEPTION 'issue_invoice: invalid invoice prefix %', v_prefix;
  END IF;

  v_fy := invoice_financial_year(v_now);

  INSERT INTO invoice_sequences (financial_year, last_number, updated_at)
  VALUES (v_fy, 1, v_now)
  ON CONFLICT (financial_year) DO UPDATE
    SET last_number = invoice_sequences.last_number + 1,
        updated_at = v_now
  RETURNING last_number INTO v_seq;

  INSERT INTO invoices (
    account_id, subscription_id, payment_id,
    invoice_number, financial_year, sequence_number,
    amount, tax, total, currency, status,
    gross_amount, discount_amount,
    tax_treatment, place_of_supply_state_code, gst_rate,
    cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
    seller_snapshot, buyer_snapshot, line_items,
    source, created_by, notes, issued_at
  ) VALUES (
    p_account_id, p_subscription_id, p_payment_id,
    -- lpad would TRUNCATE past 5 digits; only pad below 100000.
    v_prefix || '/' || v_fy || '/' ||
      CASE WHEN v_seq < 100000 THEN lpad(v_seq::text, 5, '0') ELSE v_seq::text END,
    v_fy, v_seq,
    p_taxable_amount, p_cgst_amount + p_sgst_amount + p_igst_amount, p_total, p_currency, p_status,
    COALESCE(p_gross_amount, p_taxable_amount), COALESCE(p_discount_amount, 0),
    p_tax_treatment, p_place_of_supply_state_code, p_gst_rate,
    p_cgst_rate, p_cgst_amount, p_sgst_rate, p_sgst_amount, p_igst_rate, p_igst_amount,
    p_seller_snapshot, p_buyer_snapshot, p_line_items,
    p_source, p_created_by, p_notes, v_now
  )
  RETURNING * INTO v_row;

  INSERT INTO billing_audit_log (
    actor_user_id, actor_type, action, entity_type, entity_id, account_id, after, reason
  ) VALUES (
    p_created_by, p_actor_type, 'invoice.issued', 'invoice', v_row.id::text, p_account_id,
    jsonb_build_object(
      'invoice_number', v_row.invoice_number,
      'total', v_row.total,
      'tax_treatment', v_row.tax_treatment,
      'source', v_row.source,
      'payment_id', v_row.payment_id
    ),
    p_audit_reason
  );

  RETURN jsonb_build_object('created', true, 'invoice', to_jsonb(v_row));
END;
$$;

-- ============================================================
-- 10. void_invoice() — status → void + audit, atomically
-- ============================================================
CREATE OR REPLACE FUNCTION void_invoice(
  p_invoice_id UUID,
  p_reason TEXT,
  p_actor_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_before invoices;
  v_row invoices;
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'void_invoice: a reason is required' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_before FROM invoices WHERE id = p_invoice_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'void_invoice: invoice not found' USING ERRCODE = 'P0002';
  END IF;

  UPDATE invoices
    SET status = 'void',
        voided_at = now(),
        void_reason = btrim(p_reason),
        voided_by = p_actor_user_id
    WHERE id = p_invoice_id
    RETURNING * INTO v_row;

  INSERT INTO billing_audit_log (
    actor_user_id, actor_type, action, entity_type, entity_id, account_id, before, after, reason
  ) VALUES (
    p_actor_user_id, 'platform_admin', 'invoice.voided', 'invoice', v_row.id::text, v_row.account_id,
    jsonb_build_object('status', v_before.status),
    jsonb_build_object('status', v_row.status, 'invoice_number', v_row.invoice_number),
    btrim(p_reason)
  );

  RETURN to_jsonb(v_row);
END;
$$;

-- ============================================================
-- 11. Privileges — service role only
-- ============================================================
-- Postgres grants EXECUTE to PUBLIC by default, and Supabase's
-- default privileges extend that to anon/authenticated. These
-- functions write financial records, so strip every client role.
REVOKE ALL ON FUNCTION issue_invoice(
  UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC,
  NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, JSONB, JSONB, TEXT, UUID, TEXT, TEXT, TEXT,
  NUMERIC, NUMERIC
) FROM PUBLIC;
REVOKE ALL ON FUNCTION void_invoice(UUID, TEXT, UUID) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION issue_invoice(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, JSONB, JSONB, TEXT, UUID, TEXT, TEXT, TEXT, NUMERIC, NUMERIC) FROM anon';
    EXECUTE 'REVOKE ALL ON FUNCTION void_invoice(UUID, TEXT, UUID) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION issue_invoice(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, JSONB, JSONB, TEXT, UUID, TEXT, TEXT, TEXT, NUMERIC, NUMERIC) FROM authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION void_invoice(UUID, TEXT, UUID) FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION issue_invoice(UUID, UUID, UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC, JSONB, JSONB, JSONB, TEXT, UUID, TEXT, TEXT, TEXT, NUMERIC, NUMERIC) TO service_role';
    EXECUTE 'GRANT EXECUTE ON FUNCTION void_invoice(UUID, TEXT, UUID) TO service_role';
  END IF;
END
$$;
