-- ============================================================
-- 040_saas_billing.sql — SaaS billing & subscription management
--
-- Turns wacrm from "one deploy per company" into a hosted B2B SaaS:
-- companies (== `accounts`, the existing tenant table from migration
-- 017) subscribe to a plan and pay the *platform operator* on a
-- recurring basis. This is billing FOR the CRM itself, not a
-- customer-payments feature inside the CRM.
--
-- Reuses the existing tenancy primitive end to end:
--   - every billing row is scoped by accounts.id
--   - every RLS policy is built on the existing is_account_member()
--     SECURITY DEFINER helper from 017_account_sharing.sql
--   - role tiers match the existing hierarchy (viewer reads, admin+
--     writes billing_details, nothing is ever client-writable for
--     subscriptions/payments/invoices — those are server/webhook only)
--
-- New tables
--   platform_admins       — who can see /admin/billing (see note below)
--   plans                 — the SaaS pricing catalog (platform-owned)
--   subscriptions          — one company's subscription to a plan
--   payments               — individual charges
--   invoices                — billing documents
--   billing_details         — company billing/tax info (GSTIN etc.)
--   billing_webhook_events — idempotency ledger for provider webhooks
--
-- Why platform_admins is its own table, not a `profiles.is_platform_
-- admin` boolean: Postgres RLS has no column-level WITH CHECK — a
-- policy that allows a user to UPDATE their own profiles row (which
-- already exists: `profiles_update ... USING (auth.uid() = user_id)`)
-- would let them flip ANY column on that row, including a boolean
-- admin flag, via a plain PATCH. A separate table with zero client
-- write policies closes that off entirely: only the service role
-- (i.e. an operator running SQL by hand, or a future signed admin
-- tool) can ever insert into it.
--
-- Idempotent — safe to run multiple times, same conventions as every
-- prior migration in this repo (IF NOT EXISTS / DROP POLICY IF EXISTS).
-- ============================================================

-- ============================================================
-- PLATFORM_ADMINS
-- ============================================================
CREATE TABLE IF NOT EXISTS platform_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE platform_admins ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS platform_admins_select ON platform_admins;
CREATE POLICY platform_admins_select ON platform_admins FOR SELECT
  USING (auth.uid() = user_id);
-- No INSERT/UPDATE/DELETE policy for any client role — grants happen
-- exclusively via the service role (see docs/billing.md for the
-- one-line SQL to run in the Supabase SQL editor).

CREATE OR REPLACE FUNCTION is_platform_admin(target_user_id UUID DEFAULT auth.uid())
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM platform_admins WHERE user_id = target_user_id
  );
$$;

ALTER FUNCTION is_platform_admin(UUID) OWNER TO postgres;
GRANT EXECUTE ON FUNCTION is_platform_admin(UUID) TO authenticated, service_role;

-- ============================================================
-- PLANS — the SaaS pricing catalog. NOT account-scoped: this is the
-- platform operator's shared price list, same for every company.
-- ============================================================
CREATE TABLE IF NOT EXISTS plans (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  price_monthly NUMERIC(12,2) NOT NULL DEFAULT 0,
  price_yearly NUMERIC(12,2) NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'INR',
  -- Human-readable bullet list for the pricing page, e.g.
  -- ["Shared inbox", "3 WhatsApp numbers", "Automations"].
  features JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Machine-checked entitlements. Keys read by
  -- src/lib/billing/entitlements.ts — see that file for the full set
  -- (max_team_members, max_whatsapp_numbers, max_contacts,
  -- max_conversations_per_month, max_broadcasts_per_month,
  -- max_automation_runs_per_month, ai_replies_per_month,
  -- api_requests_per_month). A missing key or -1 means "unlimited".
  limits JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Provider-side plan ids (Razorpay "Plan" objects), one per billing
  -- cycle since Razorpay plans are cycle-fixed. Null until an operator
  -- wires the plan up in the provider dashboard/API — a plan can exist
  -- in wacrm (for display) before it's purchasable.
  provider_plan_id_monthly TEXT,
  provider_plan_id_yearly TEXT,
  is_active BOOLEAN NOT NULL DEFAULT true,
  -- Active-but-hidden plans (e.g. legacy/grandfathered pricing kept
  -- for existing subscribers) stay is_active so they keep working but
  -- drop off the public pricing page.
  is_public BOOLEAN NOT NULL DEFAULT true,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE plans ENABLE ROW LEVEL SECURITY;

-- Readable by anyone (including signed-out visitors on /pricing).
-- Only active plans are exposed; is_public filtering happens in the
-- app layer for the "current-plan-but-hidden" case described above.
DROP POLICY IF EXISTS plans_select ON plans;
CREATE POLICY plans_select ON plans FOR SELECT
  TO anon, authenticated
  USING (is_active = true);
-- No client INSERT/UPDATE/DELETE — the admin plan editor writes via
-- the service role from a platform-admin-gated API route.

DROP TRIGGER IF EXISTS set_updated_at ON plans;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON plans
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- SUBSCRIPTIONS — one row per company's relationship to a plan.
-- ============================================================
CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plan_id UUID NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'incomplete'
    CHECK (status IN ('trialing', 'active', 'past_due', 'paused', 'canceled', 'expired', 'incomplete')),
  billing_cycle TEXT NOT NULL DEFAULT 'monthly'
    CHECK (billing_cycle IN ('monthly', 'yearly')),
  provider TEXT NOT NULL DEFAULT 'razorpay',
  provider_customer_id TEXT,
  provider_subscription_id TEXT,
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  trial_ends_at TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
  canceled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one "live" (billable) subscription per account. Historical
-- canceled/expired rows are kept for the payment/invoice trail rather
-- than deleted or overwritten, so this partial unique index only
-- constrains the still-relevant statuses.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_live_subscription_per_account
  ON subscriptions(account_id)
  WHERE status IN ('trialing', 'active', 'past_due', 'paused', 'incomplete');

-- Plain (non-partial) unique index — deliberately NOT filtered on
-- `WHERE provider_subscription_id IS NOT NULL`. Postgres already
-- treats NULL <> NULL for uniqueness purposes (any number of rows
-- with a NULL provider_subscription_id are allowed), and a plain
-- index is the only kind `ON CONFLICT (…)` from the Supabase client's
-- `.upsert()` can target — a partial index needs the same WHERE
-- clause repeated in the conflict clause, which postgrest-js has no
-- way to express.
CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_provider_sub_id
  ON subscriptions(provider, provider_subscription_id);

CREATE INDEX IF NOT EXISTS idx_subscriptions_account ON subscriptions(account_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_plan ON subscriptions(plan_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_status ON subscriptions(status);

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS subscriptions_select ON subscriptions;
CREATE POLICY subscriptions_select ON subscriptions FOR SELECT
  USING (is_account_member(account_id));
-- No client INSERT/UPDATE/DELETE. Rows are written by:
--   - the checkout API route (server-side, service role, after
--     requireRole('admin') resolves account_id from the session)
--   - the payment-provider webhook handler (service role, after
--     verifying the provider's signature)
-- A customer can never set their own status to 'active' or point
-- their subscription at a different plan from the browser.

DROP TRIGGER IF EXISTS set_updated_at ON subscriptions;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON subscriptions
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- PAYMENTS
-- ============================================================
CREATE TABLE IF NOT EXISTS payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
  provider TEXT NOT NULL DEFAULT 'razorpay',
  provider_payment_id TEXT,
  provider_order_id TEXT,
  amount NUMERIC(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'authorized', 'captured', 'failed', 'refunded')),
  method TEXT,
  paid_at TIMESTAMPTZ,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Plain unique index — see the comment on
-- idx_subscriptions_provider_sub_id above for why this isn't
-- filtered on `WHERE provider_payment_id IS NOT NULL`.
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_provider_payment_id
  ON payments(provider, provider_payment_id);

CREATE INDEX IF NOT EXISTS idx_payments_account ON payments(account_id);
CREATE INDEX IF NOT EXISTS idx_payments_subscription ON payments(subscription_id);

ALTER TABLE payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS payments_select ON payments;
CREATE POLICY payments_select ON payments FOR SELECT
  USING (is_account_member(account_id));
-- No client writes — webhook / service-role only. A customer can
-- never mark their own payment 'captured'.

-- ============================================================
-- INVOICES
-- ============================================================
CREATE TABLE IF NOT EXISTS invoices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  subscription_id UUID REFERENCES subscriptions(id) ON DELETE SET NULL,
  payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
  invoice_number TEXT NOT NULL UNIQUE,
  provider_invoice_id TEXT,
  amount NUMERIC(12,2) NOT NULL,
  tax NUMERIC(12,2) NOT NULL DEFAULT 0,
  total NUMERIC(12,2) NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  status TEXT NOT NULL DEFAULT 'issued'
    CHECK (status IN ('draft', 'issued', 'paid', 'void', 'uncollectible')),
  invoice_url TEXT,
  invoice_pdf_url TEXT,
  issued_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_invoices_account ON invoices(account_id);
CREATE INDEX IF NOT EXISTS idx_invoices_subscription ON invoices(subscription_id);

ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS invoices_select ON invoices;
CREATE POLICY invoices_select ON invoices FOR SELECT
  USING (is_account_member(account_id));
-- No client writes — service role only (webhook-driven).

-- ============================================================
-- BILLING_DETAILS — company billing/tax info. Deliberately separate
-- from `profiles` (personal) and `accounts` (workspace identity) so
-- GST invoicing can read a stable, admin-owned record.
-- ============================================================
CREATE TABLE IF NOT EXISTS billing_details (
  account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  company_name TEXT,
  billing_email TEXT,
  billing_address TEXT,
  gstin TEXT,
  tax_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE billing_details ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS billing_details_select ON billing_details;
DROP POLICY IF EXISTS billing_details_insert ON billing_details;
DROP POLICY IF EXISTS billing_details_update ON billing_details;
CREATE POLICY billing_details_select ON billing_details FOR SELECT
  USING (is_account_member(account_id));
CREATE POLICY billing_details_insert ON billing_details FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));
CREATE POLICY billing_details_update ON billing_details FOR UPDATE
  USING (is_account_member(account_id, 'admin'))
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP TRIGGER IF EXISTS set_updated_at ON billing_details;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON billing_details
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- BILLING_WEBHOOK_EVENTS — idempotency ledger for inbound
-- payment-provider webhooks. Distinct from the existing
-- `webhook_endpoints` / outbound-webhook machinery (028), which is
-- wacrm delivering events TO customers, not receiving them from a
-- payment provider.
-- ============================================================
CREATE TABLE IF NOT EXISTS billing_webhook_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(provider, provider_event_id)
);

ALTER TABLE billing_webhook_events ENABLE ROW LEVEL SECURITY;
-- No policies at all — service role only, by design. RLS with zero
-- policies denies every client role outright.

-- ============================================================
-- SEED — starter catalog. ON CONFLICT (slug) DO NOTHING so re-running
-- this migration never clobbers prices an operator has since edited
-- from /admin/billing. Example values per the product brief; adjust
-- freely from the admin UI — nothing in the app hardcodes these.
-- ============================================================
INSERT INTO plans (slug, name, description, price_monthly, price_yearly, currency, features, limits, sort_order)
VALUES
  (
    'starter', 'Starter', 'For small teams getting started with WhatsApp CRM.',
    999, 9999, 'INR',
    '["Shared inbox", "1 WhatsApp number", "Sales pipeline", "Basic automations"]'::jsonb,
    '{"max_team_members": 3, "max_whatsapp_numbers": 1, "max_contacts": 2000, "max_conversations_per_month": 1000, "max_broadcasts_per_month": 4, "max_automation_runs_per_month": 1000, "ai_replies_per_month": 0, "api_requests_per_month": 5000}'::jsonb,
    1
  ),
  (
    'business', 'Business', 'For growing teams that need more automation and reach.',
    2499, 24999, 'INR',
    '["Shared inbox", "3 WhatsApp numbers", "Sales pipeline", "Automations + Flows", "AI reply assistant", "Public API"]'::jsonb,
    '{"max_team_members": 10, "max_whatsapp_numbers": 3, "max_contacts": 10000, "max_conversations_per_month": 5000, "max_broadcasts_per_month": 20, "max_automation_runs_per_month": 10000, "ai_replies_per_month": 2000, "api_requests_per_month": 50000}'::jsonb,
    2
  ),
  (
    'enterprise', 'Enterprise', 'For larger teams with high-volume messaging and premium support.',
    5999, 59999, 'INR',
    '["Shared inbox", "10 WhatsApp numbers", "Sales pipeline", "Automations + Flows", "AI reply assistant", "Public API", "Priority support"]'::jsonb,
    '{"max_team_members": -1, "max_whatsapp_numbers": 10, "max_contacts": -1, "max_conversations_per_month": -1, "max_broadcasts_per_month": -1, "max_automation_runs_per_month": -1, "ai_replies_per_month": 20000, "api_requests_per_month": -1}'::jsonb,
    3
  )
ON CONFLICT (slug) DO NOTHING;
