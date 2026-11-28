-- ============================================================
-- 041_saas_billing_enforcement.sql — hardens 040_saas_billing.sql:
-- DB-level plan-limit enforcement, trial support, and pricing-page
-- display flags.
--
-- WHY A DB-LEVEL ENFORCEMENT LAYER
--
-- Phase 5 of the billing spec requires "the server must enforce
-- limits... do not rely only on frontend validation." Most of wacrm's
-- write paths already go through a Next.js API route where an
-- app-level `checkLimit()` call (src/lib/billing/entitlements.ts) is
-- the natural gate. But two resources are created by a DIRECT client
-- insert straight against PostgREST under RLS — the contact form /
-- CSV import (`contacts`) and the broadcast wizard
-- (`broadcasts`) — with no server route in the path at all to hang an
-- app-level check on. For those, only a database trigger is a real
-- enforcement boundary; a route-level check would be security theater
-- (trivially bypassed by calling PostgREST directly with the same
-- session, which is exactly what the React app already does).
--
-- WHY service_role IS EXEMPTED IN THE TRIGGER
--
-- `service_role` is used for two very different things in this app:
--   1. Internal system writes that must never fail a customer's
--      inbound message — the WhatsApp webhook auto-creating a contact
--      for a first-time sender. Blocking that would silently drop a
--      customer's message because the *business* forgot to upgrade —
--      worse than a temporary overage, and explicitly against the
--      product policy ("never delete/lose customer data").
--   2. The public API (`/api/v1/*`), which also uses the service-role
--      client (no user session exists for a Bearer-token caller) but
--      IS a customer-controlled action that should be limited.
-- A trigger cannot tell these apart (both run as the same Postgres
-- role). So the trigger exempts service_role uniformly, and case (2)
-- is covered instead by explicit `checkLimit()` calls added at the
-- application layer in the /api/v1 routes themselves — see
-- src/lib/api/v1/contacts.ts (findOrCreateContact) and
-- src/app/api/v1/broadcasts/route.ts. Layered together, every path
-- is covered; only the webhook's own inbound-message contact creation
-- is deliberately, permanently exempt.
-- ============================================================

-- ============================================================
-- PLANS — display flags used by the pricing page.
-- ============================================================
ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS is_popular BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS trial_days INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN plans.is_popular IS
  'Shows a "Most popular" badge on /pricing. At most one plan should be flagged at a time — the UI does not enforce this, it is an editorial choice made from /admin/billing/plans.';
COMMENT ON COLUMN plans.trial_days IS
  'Free-trial length for a companys FIRST-EVER subscription on this plan. 0 = no trial. Applied by deferring the Razorpay subscriptions start_at (see src/lib/billing/provider/razorpay.ts) rather than a separate un-billed state, so the provider stays the single source of truth for when the first charge happens.';

-- Business gets a sensible default "most popular" flag to match the
-- product brief's pricing mockup. Only touches the seed row created
-- by 040 (ON CONFLICT there means this row may not exist if an
-- operator already deleted/renamed it — the UPDATE is then a no-op,
-- which is fine).
UPDATE plans SET is_popular = true WHERE slug = 'business' AND is_popular = false;

-- ============================================================
-- GENERIC PLAN-LIMIT ENFORCEMENT TRIGGERS
--
-- Two flavours:
--   enforce_plan_limit_total()   — all-time row count (contacts)
--   enforce_plan_limit_monthly() — count since the start of the
--                                  current calendar month (broadcasts)
--
-- Both take the limit key as a trigger argument (TG_ARGV[0]) so one
-- function backs every table; TG_TABLE_NAME supplies the table to
-- count. Mirrors src/lib/billing/entitlements.ts's fallback rules
-- exactly so the DB and the TS usage/limit service never disagree:
--   - no subscription row ever            → unrestricted
--   - most recent subscription is lapsed  → blocked (limit = 0)
--   - limit key missing or -1             → unlimited
-- ============================================================

CREATE OR REPLACE FUNCTION enforce_plan_limit_total()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit_key TEXT := TG_ARGV[0];
  v_status TEXT;
  v_limit_value INTEGER;
  v_current_count INTEGER;
BEGIN
  IF auth.role() = 'service_role' THEN
    RETURN NEW;
  END IF;

  SELECT s.status, (p.limits->>v_limit_key)::INTEGER
    INTO v_status, v_limit_value
  FROM subscriptions s
  JOIN plans p ON p.id = s.plan_id
  WHERE s.account_id = NEW.account_id
  ORDER BY s.created_at DESC
  LIMIT 1;

  -- No subscription row at all (never subscribed) is UNRESTRICTED —
  -- mirrors src/lib/billing/entitlements.ts's getPlanLimits() exactly;
  -- see that module's header comment for why (blocking core CRM
  -- operation before a company has even chosen a plan is a worse
  -- outcome than a temporary unmetered period, and broke existing
  -- functionality when tried). A LAPSED subscription (had one, no
  -- longer entitled) DOES block new creation.
  IF v_status IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_status NOT IN ('trialing', 'active', 'past_due') THEN
    v_limit_value := 0; -- lapsed — block new creation
  END IF;

  IF v_limit_value IS NULL OR v_limit_value < 0 THEN
    RETURN NEW; -- limit key absent, or -1 = unlimited
  END IF;

  EXECUTE format('SELECT count(*) FROM %I WHERE account_id = $1', TG_TABLE_NAME)
    INTO v_current_count
    USING NEW.account_id;

  IF v_current_count >= v_limit_value THEN
    RAISE EXCEPTION 'plan limit reached: your plan allows at most % %(s) — upgrade your plan to add more',
      v_limit_value, replace(replace(v_limit_key, 'max_', ''), '_', ' ')
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION enforce_plan_limit_total() OWNER TO postgres;

CREATE OR REPLACE FUNCTION enforce_plan_limit_monthly()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit_key TEXT := TG_ARGV[0];
  v_status TEXT;
  v_limit_value INTEGER;
  v_current_count INTEGER;
BEGIN
  IF auth.role() = 'service_role' THEN
    RETURN NEW;
  END IF;

  SELECT s.status, (p.limits->>v_limit_key)::INTEGER
    INTO v_status, v_limit_value
  FROM subscriptions s
  JOIN plans p ON p.id = s.plan_id
  WHERE s.account_id = NEW.account_id
  ORDER BY s.created_at DESC
  LIMIT 1;

  -- See the matching comment in enforce_plan_limit_total() above — no
  -- subscription is unrestricted; only a lapsed one is zero-limit.
  IF v_status IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_status NOT IN ('trialing', 'active', 'past_due') THEN
    v_limit_value := 0;
  END IF;

  IF v_limit_value IS NULL OR v_limit_value < 0 THEN
    RETURN NEW;
  END IF;

  EXECUTE format(
    'SELECT count(*) FROM %I WHERE account_id = $1 AND created_at >= date_trunc(''month'', now())',
    TG_TABLE_NAME
  )
    INTO v_current_count
    USING NEW.account_id;

  IF v_current_count >= v_limit_value THEN
    RAISE EXCEPTION 'plan limit reached: your plan allows at most % %(s) per month — upgrade your plan to add more',
      v_limit_value, replace(replace(v_limit_key, 'max_', ''), '_per_month', '')
      USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION enforce_plan_limit_monthly() OWNER TO postgres;

DROP TRIGGER IF EXISTS enforce_contacts_limit ON contacts;
CREATE TRIGGER enforce_contacts_limit
  BEFORE INSERT ON contacts
  FOR EACH ROW EXECUTE FUNCTION enforce_plan_limit_total('max_contacts');

DROP TRIGGER IF EXISTS enforce_broadcasts_limit ON broadcasts;
CREATE TRIGGER enforce_broadcasts_limit
  BEFORE INSERT ON broadcasts
  FOR EACH ROW EXECUTE FUNCTION enforce_plan_limit_monthly('max_broadcasts_per_month');

-- Lookup index matching the trigger's WHERE clause (account_id, most
-- recent by created_at) — cheap, and this is now a hot path on two of
-- the app's highest-write-volume tables.
CREATE INDEX IF NOT EXISTS idx_subscriptions_account_created
  ON subscriptions(account_id, created_at DESC);
