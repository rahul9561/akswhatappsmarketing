-- ============================================================
-- 042_saas_billing_plan_pricing_update.sql
--
-- Updates the seeded Starter / Business / Enterprise plans
-- (introduced by 040_saas_billing.sql) to the authoritative
-- pricing/limits supplied by the product owner. Does NOT create a
-- new table — `plans` already exists (040) and is reused as-is; see
-- that migration for the full column list.
--
-- Idempotent UPSERT keyed on `plans.slug` (the existing
-- `UNIQUE` column from 040) — safe to run multiple times and safe
-- whether or not 040's original seed rows are still present:
--   - Row doesn't exist yet → plain INSERT with the values below.
--   - Row already exists    → UPDATE only the columns this migration
--     is actually authoritative for (name, description, prices,
--     currency, features, limits, is_popular, sort_order).
--
-- Deliberately NOT touched on conflict, so a re-run can never destroy
-- operator-configured state:
--   - provider_plan_id_monthly / provider_plan_id_yearly — these are
--     the live Razorpay "Plan" ids an operator pastes in from
--     /admin/billing/plans. This migration does not set them (see
--     the note at the bottom of this file — real Razorpay plan ids
--     are required separately, and none are invented here).
--   - is_active / is_public — an operator may have deliberately
--     hidden or deactivated one of these plans; a pricing update
--     shouldn't silently reactivate/re-publish it.
--   - trial_days — plans.trial_days (041) is a separate editorial
--     choice, untouched here.
--
-- `limits` merges rather than replaces on conflict
-- (`plans.limits || EXCLUDED.limits`): this migration only speaks to
-- the 7 limit keys the product owner specified (team members,
-- WhatsApp numbers, contacts, broadcasts/month, automation runs/
-- month, AI replies/month, API requests/month). `max_conversations_
-- per_month` — part of the documented limits convention (see 040's
-- column comment on `plans.limits`) but not mentioned in this
-- request — is carried forward UNCHANGED from the original 040 seed
-- value for a fresh insert, and left alone entirely on update, so no
-- number is invented for a key nobody specified.
-- ============================================================

INSERT INTO plans (
  slug, name, description,
  price_monthly, price_yearly, currency,
  features, limits, is_popular, sort_order
)
VALUES
  (
    'starter',
    'Starter',
    'For small teams getting started with WhatsApp CRM.',
    999, 9999, 'INR',
    '["Shared inbox", "1 WhatsApp number", "Sales pipeline", "Basic automations"]'::jsonb,
    '{
      "max_team_members": 3,
      "max_whatsapp_numbers": 1,
      "max_contacts": 5000,
      "max_conversations_per_month": 1000,
      "max_broadcasts_per_month": 100,
      "max_automation_runs_per_month": 1000,
      "ai_replies_per_month": 500,
      "api_requests_per_month": 1000
    }'::jsonb,
    false,
    1
  ),
  (
    'business',
    'Business',
    'For growing businesses that need advanced WhatsApp automation and CRM.',
    2499, 24999, 'INR',
    '["Shared inbox", "3 WhatsApp numbers", "Sales pipeline", "Automations + Flows", "AI reply assistant", "Public API"]'::jsonb,
    '{
      "max_team_members": 10,
      "max_whatsapp_numbers": 3,
      "max_contacts": 25000,
      "max_conversations_per_month": 5000,
      "max_broadcasts_per_month": 500,
      "max_automation_runs_per_month": 5000,
      "ai_replies_per_month": 2500,
      "api_requests_per_month": 10000
    }'::jsonb,
    -- Marked most-popular per the product brief. The pricing page
    -- (src/app/pricing/page.tsx) already reads plans.is_popular and
    -- renders a "Most popular" badge for whichever row has it set.
    true,
    2
  ),
  (
    'enterprise',
    'Enterprise',
    'For larger organizations with advanced automation, AI and API requirements.',
    5999, 59999, 'INR',
    '["Shared inbox", "10 WhatsApp numbers", "Sales pipeline", "Automations + Flows", "AI reply assistant", "Public API", "Priority support"]'::jsonb,
    '{
      "max_team_members": 25,
      "max_whatsapp_numbers": 10,
      "max_contacts": 100000,
      "max_conversations_per_month": -1,
      "max_broadcasts_per_month": 2000,
      "max_automation_runs_per_month": 20000,
      "ai_replies_per_month": 10000,
      "api_requests_per_month": 100000
    }'::jsonb,
    false,
    3
  )
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  price_monthly = EXCLUDED.price_monthly,
  price_yearly = EXCLUDED.price_yearly,
  currency = EXCLUDED.currency,
  features = EXCLUDED.features,
  -- Merge, not replace: only the keys named above are ever
  -- overwritten; any other key already on the row (an admin's custom
  -- limit, or max_conversations_per_month if it was hand-edited)
  -- survives untouched.
  limits = plans.limits || EXCLUDED.limits,
  is_popular = EXCLUDED.is_popular,
  sort_order = EXCLUDED.sort_order;

-- ============================================================
-- Razorpay plan ids are intentionally NOT set here.
--
-- provider_plan_id_monthly / provider_plan_id_yearly stay NULL for a
-- freshly inserted row (omitted from the INSERT column list above —
-- the column has no default beyond NULL) and are never touched for
-- an existing row (omitted from the UPDATE SET list above).
--
-- ACTION REQUIRED before these plans are purchasable:
--   1. In the Razorpay Dashboard (or via POST /v1/plans), create one
--      Razorpay "Plan" per wacrm plan PER billing cycle — six Plans
--      total (starter/business/enterprise × monthly/yearly).
--   2. From /admin/billing/plans in this app, paste each Razorpay
--      Plan id into the matching "Razorpay plan id — monthly/yearly"
--      field. See docs/billing.md, section 8, for the full walkthrough.
-- Until that's done, POST /api/billing/checkout refuses with
-- "This plan is not yet available for purchase" for that plan/cycle
-- — the plan still displays correctly on /pricing either way.
-- ============================================================
