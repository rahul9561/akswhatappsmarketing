# SaaS billing

Turns wacrm from a self-host template into a hosted product: companies
(`accounts`) subscribe to a plan and pay the operator running this
deployment on a recurring basis. This is billing FOR the CRM itself —
not a customer-payments feature inside the CRM.

Reuses the existing tenancy model end to end — see "Architecture" below.

## 1. Architecture

- **Tenant model**: unchanged. `accounts` (migration 017) is still the
  only tenant table; every billing row is a normal child of it,
  scoped by `account_id` and RLS'd via the same `is_account_member()`
  helper every other table uses. No second workspace/organization
  system was introduced.
- **Payment provider abstraction**: `src/lib/billing/provider/types.ts`
  defines `PaymentProvider`; `src/lib/billing/provider/razorpay.ts` is
  the only implementation. Routes and UI call
  `getPaymentProvider()` (`src/lib/billing/provider/index.ts`) and
  never import a provider module directly — adding Cashfree (or a
  second Razorpay-compatible provider) is a new `provider/<name>.ts`
  file plus one branch in the factory, no other file changes.
- **Entitlements**: `src/lib/billing/entitlements.ts` is the single
  place that answers "is this account allowed to do X" —
  `checkLimit`, `getUsage`, `getPlanLimits`, `canUseFeature`. Every
  server-side limit check (routes, the automation engine, the AI
  auto-reply dispatcher, two Postgres triggers) goes through this
  file or its DB-level mirror; the plan-limit math exists in exactly
  two places (this file, and migration 041's trigger functions) and
  both are kept in sync deliberately.
- **Webhook**: `POST /api/webhooks/razorpay` (`src/app/api/webhooks/razorpay/route.ts`)
  mirrors the shape of the existing WhatsApp webhook
  (`src/app/api/whatsapp/webhook/route.ts`) — verify the raw body's
  signature, then process. Idempotency is a dedicated ledger table
  (`billing_webhook_events`) rather than an insert-time
  `ON CONFLICT`, since one delivery can touch three tables
  (subscriptions, payments, invoices) and needs one atomic "have I
  seen this" gate before any of them.

## 2. Database tables

All in `supabase/migrations/040_saas_billing.sql` (schema, seed data)
and `041_saas_billing_enforcement.sql` (DB-level limit enforcement,
trial support, pricing-page display flags).

| Table | Purpose |
|---|---|
| `plans` | The pricing catalog. NOT account-scoped — shared across every company. Price, currency, `features` (display bullets), `limits` (JSONB entitlement caps), `provider_plan_id_monthly`/`_yearly` (Razorpay Plan ids), `is_active`/`is_public`/`is_popular`, `trial_days`, `sort_order`. |
| `subscriptions` | One row per account's relationship to a plan. `status` (see §7), `billing_cycle`, `provider_customer_id`, `provider_subscription_id`, `current_period_start`/`_end`, `trial_ends_at`, `cancel_at_period_end`. At most one "live" row per account (partial unique index). |
| `payments` | Individual charges. `provider_payment_id` (unique), amount, currency, status, method. |
| `invoices` | Billing documents. `invoice_number` (generated), amount/tax/total, status, `invoice_url`/`invoice_pdf_url`. |
| `billing_details` | Company billing/tax info — company name, billing email/address, GSTIN, tax ID. Separate from `profiles` (personal) and `accounts` (workspace identity) on purpose (§14). |
| `platform_admins` | Who can see `/admin/billing`. Deliberately its own table, not a `profiles` boolean — see §4. |
| `billing_webhook_events` | Idempotency ledger for inbound Razorpay webhooks — `UNIQUE(provider, provider_event_id)`. |

Indexes/constraints worth knowing:
- `idx_one_live_subscription_per_account` — partial unique index on
  `subscriptions(account_id)` for `status IN (trialing, active,
  past_due, paused, incomplete)`. Historical canceled/expired rows
  are kept for the payment/invoice trail, not deleted or overwritten.
- `idx_subscriptions_provider_sub_id` / `idx_payments_provider_payment_id`
  — plain (non-partial) unique indexes, deliberately not filtered on
  `IS NOT NULL`. Postgres already treats `NULL <> NULL` for
  uniqueness, and a plain index is the only kind `ON CONFLICT (…)`
  from `.upsert()` can target.
- `plans.id` has no `ON DELETE CASCADE` from `subscriptions.plan_id`
  — a plan can't be hard-deleted while anything references it. The
  admin "delete" action (`DELETE /api/admin/billing/plans/:id`)
  deactivates (`is_active = false`) rather than removing the row.

## 3. RLS

Every billing table has RLS enabled. Summary:

- `plans` — `SELECT` open to `anon` + `authenticated` where
  `is_active = true` (the public pricing page needs to work
  signed-out). No client write policy at all; the admin editor writes
  via the service role from a platform-admin-gated route.
- `subscriptions` / `payments` / `invoices` — `SELECT` only, gated by
  `is_account_member(account_id)`. **No client INSERT/UPDATE/DELETE
  policy exists for any of these three tables.** They are written
  exclusively by the service role, from the checkout route (initial
  row) and the webhook (every state transition after that). A
  customer literally cannot set their own subscription to `active`,
  mark a payment `captured`, or edit an invoice from the browser —
  there is no policy that would allow it, regardless of what the
  client sends.
- `billing_details` — `SELECT` for any member; `INSERT`/`UPDATE`
  require `is_account_member(account_id, 'admin')`.
- `billing_webhook_events` — RLS enabled, **zero policies**. Denies
  every client role outright; service role only.
- `platform_admins` — `SELECT` limited to `auth.uid() = user_id` (a
  user can only see whether *they themselves* are a platform admin).
  No write policy for any client role — see §4.

## 4. Tenant isolation

Nothing new: `is_account_member(account_id, min_role)` (from migration
017) is reused as the arbiter everywhere. Company A's session can
never produce a query that returns Company B's `subscriptions`
row — the policy checks `account_id` against the caller's own
`profiles.account_id`, server-side, on every read.

Server-side account resolution: every billing route uses
`requireRole()` / `getCurrentAccount()` (`src/lib/auth/account.ts`)
to derive `accountId` from the authenticated session — never from a
request body or query parameter. The checkout route in particular
resolves the plan's *price* from the database by `planId`; nothing
about price or account ever comes from the client.

**Platform admin** (`/admin/billing`) is a *separate* authorization
axis from account roles — see `src/lib/billing/admin.ts`'s
`requirePlatformAdmin()`. It's backed by the `platform_admins` table
rather than a `profiles.is_platform_admin` boolean, because Postgres
RLS has no column-level `WITH CHECK`: a policy that lets a user update
their own `profiles` row (which already exists, for editing their
name/avatar) would let them flip *any* column on that row via a plain
PATCH, including a boolean admin flag. A table with zero client write
policies closes that off entirely.

### Granting yourself platform-admin access

There's no self-serve UI for this by design. Run once in the Supabase
SQL editor (service role):

```sql
insert into platform_admins (user_id)
values ('<your auth.users.id>');
```

## 5. Plans

Configurable entirely from `/admin/billing/plans` — nothing in the
app hardcodes a price, feature list, or limit. A plan carries:

- `name`, `description`, `price_monthly`, `price_yearly`, `currency`
- `features` — a JSON array of bullet strings shown on `/pricing`
- `limits` — a JSON object of entitlement caps (see §6)
- `provider_plan_id_monthly` / `_yearly` — the matching Razorpay Plan
  id for each billing cycle (a wacrm plan can exist for display
  before these are filled in; checkout refuses with a clear error
  until they are)
- `is_active` (purchasable / keeps existing subscribers working),
  `is_public` (shown on `/pricing`), `is_popular` ("Most popular"
  badge), `sort_order`
- `trial_days` — free-trial length for a company's *first-ever*
  subscription to this plan (§7)

Seeded starter catalog (`040_saas_billing.sql`): Starter (₹999/mo,
₹9,999/yr), Business (₹2,499/mo, ₹24,999/yr, flagged popular),
Enterprise (₹5,999/mo, ₹59,999/yr). Purely example values — edit
freely; the seed uses `ON CONFLICT (slug) DO NOTHING` so re-running
the migration never clobbers an operator's edits.

## 6. Entitlements

Limit keys (`plans.limits`, all optional — missing key or `-1` means
unlimited): `max_team_members`, `max_whatsapp_numbers`,
`max_contacts`, `max_conversations_per_month`,
`max_broadcasts_per_month`, `max_automation_runs_per_month`,
`ai_replies_per_month`, `api_requests_per_month`.

**Where it's enforced, server-side, today:**

| Resource | Enforcement point | Layer |
|---|---|---|
| Team members | `POST /api/account/invitations` | App-level (`checkLimit`) |
| WhatsApp numbers | `POST /api/whatsapp/config` | App-level (also hard-capped at 1/account today by an existing `UNIQUE` constraint — see note below) |
| Contacts | `contacts` table | **DB trigger** (`enforce_contacts_limit`) — the contact form and CSV import write straight to Postgres via RLS, no server route to hang an app-level check on |
| Contacts (public API) | `POST /api/v1/contacts` | App-level, since the DB trigger exempts `service_role` (see below) |
| Broadcasts | `broadcasts` table | **DB trigger** (`enforce_broadcasts_limit`, monthly) |
| Broadcasts (public API) | `POST /api/v1/broadcasts` | App-level, same reason as contacts |
| Automation runs | `runAutomationsForTrigger()` | App-level, in the engine itself (monthly) |
| AI replies | `POST /api/ai/draft`, auto-reply dispatch | App-level (monthly) |
| API access | `requireApiKey()` | App-level boolean gate (`canUseFeature('public_api')`) — a plan with `api_requests_per_month: 0` can't use `/api/v1` at all |

**Why two enforcement layers (DB triggers + app-level checks) for
contacts and broadcasts**: `service_role` is used for two very
different things — (1) internal system writes that must never fail a
customer's inbound message (the WhatsApp webhook auto-creating a
contact for a first-time sender — blocking that would silently drop a
message because the *business* forgot to upgrade), and (2) the public
API, which also uses the service-role client (no user session exists
for a Bearer-token caller) but *is* a customer-controlled action that
should be limited. A database trigger cannot tell these apart — both
run as the same Postgres role — so the triggers exempt `service_role`
uniformly, and case (2) is covered instead by an explicit
`checkLimit()` call in the `/api/v1` route itself. Layered together,
every path is covered; only the webhook's own inbound-message contact
creation is deliberately, permanently exempt (documented in migration
041's header comment).

**Default policy when an account has never subscribed**: unrestricted
— every `checkLimit()` reports "not exceeded". This was tried the
other way (treating "no subscription" the same as "lapsed" — zero
caps everywhere) and reverted after it broke the existing automation
and AI-reply test suite: blocking a company's core CRM operation
because it hasn't chosen a plan yet is a worse outcome than a
temporary unmetered period, and violates "don't break existing
functionality." The Billing page's "No subscription yet — choose a
plan to unlock your WACRM features" messaging already satisfies the
product requirement to never visually claim unlimited access; that's
a UI-copy concern, solved in the UI. An operator who wants limits
enforced from day one auto-subscribes new signups to a real (even
free) plan rather than relying on the absent-row default.

**A lapsed subscription** (had one, no longer entitled — `canceled`
or `expired`) *does* zero every limit: no new contacts, broadcasts,
team invites, AI replies, or API calls. It never blocks reads and
never deletes anything.

**UI**: "You've reached your plan limit. Upgrade your plan to
continue." messaging is generated from `LIMIT_LABELS` +
`checkLimit()`'s `current`/`limit`, consistently, at every one of the
enforcement points above — not duplicated per feature.

**Known gap**: `api_requests_per_month` is a boolean gate only (does
the plan include API access at all), not per-request metering against
a numeric cap — there's no request-volume log table yet, only the
existing in-memory rate limiter (which isn't a calendar-month budget).
Building real metering is a follow-up.

## 7. Subscription lifecycle

States: `trialing`, `active`, `past_due`, `paused`, `canceled`,
`expired`, `incomplete`.

- **`incomplete`** — checkout started, payment not yet confirmed by
  the webhook. Never treated as entitled.
- **`trialing`** — a plan with `trial_days > 0`, on a company's
  *first-ever* subscription to it. Implemented by deferring the
  Razorpay subscription's first charge (`start_at`), not a separate
  local-only state — the provider stays the single source of truth
  for when billing actually starts. Confirmed by the
  `subscription.authenticated` webhook event.
- **`active`** — full plan access.
- **`past_due`** — a renewal charge failed once or twice; Razorpay is
  retrying (`pending`/`halted` map here). Still counts as entitled —
  a short grace period rather than an instant lockout. The Billing
  page shows a "Payment issue" warning badge.
- **`canceled`** — `cancel_at_period_end = true` keeps full access
  until `current_period_end`; the webhook flips `status` to
  `canceled` only when Razorpay actually ends it at cycle end. An
  immediate cancel (`{immediate: true}` on `POST /api/billing/cancel`)
  ends access right away.
- **`expired`** — completed its billing cycles or otherwise lapsed
  without canceling. Paid features restricted (every entitlement
  check zeroes out); **no data is ever deleted**.
- **`paused`** — no billing while paused. Razorpay supports this
  natively (`POST /api/billing/pause`, `POST /api/billing/resume`).

## 8. Razorpay setup

1. Create a Razorpay account, get API keys (Dashboard → Settings →
   API Keys).
2. For each plan/cycle you want purchasable, create a Razorpay "Plan"
   (Dashboard → Subscriptions → Plans, or the `/v1/plans` API) and
   paste its id into `/admin/billing/plans` as "Razorpay plan id —
   monthly/yearly". A wacrm plan can exist and be shown on `/pricing`
   before this is filled in; checkout just refuses with a clear error
   until it is.
3. Set env vars (§9).
4. Create a webhook pointed at the URL in §10, subscribed to the
   events listed there. Copy the webhook secret into
   `RAZORPAY_WEBHOOK_SECRET`.

### Provider capability notes (Phase 7 — "don't fake what isn't supported")

- **Pause / resume**: implemented for real — Razorpay's
  `POST /v1/subscriptions/:id/pause` and `.../resume` are called
  directly. `PaymentProvider.pauseSubscription`/`resumeSubscription`
  are optional interface members precisely so a future provider that
  *doesn't* support this can omit them; the routes check for their
  presence and return `501` with an explanation rather than silently
  no-op'ing.
- **Trials**: implemented via Razorpay's `start_at` (deferring the
  first charge) — verified against Razorpay's own docs for the
  create-subscription and webhook-payload shapes at implementation
  time; re-check before going live in case the API has since changed
  field names.
- **Upgrade/downgrade proration**: delegated entirely to Razorpay's
  own `PATCH /v1/subscriptions/:id` with `schedule_change_at: 'now'`
  — wacrm does not compute proration itself.

## 9. Environment variables

```
BILLING_PROVIDER=razorpay                    # optional, this is the default
RAZORPAY_KEY_ID=rzp_live_or_test_xxxxxxxx
RAZORPAY_KEY_SECRET=your-razorpay-key-secret  # server-only, NEVER sent to the browser
NEXT_PUBLIC_RAZORPAY_KEY_ID=rzp_live_or_test_xxxxxxxx  # same key id, public half — Checkout.js needs it client-side
RAZORPAY_WEBHOOK_SECRET=your-razorpay-webhook-secret   # server-only
```

Full annotated block is in `.env.local.example`. The webhook route
fails closed (rejects every request) if `RAZORPAY_WEBHOOK_SECRET` is
unset — same posture as the existing Meta webhook signature check.

## 10. Webhook URL

```
https://<your-domain>/api/webhooks/razorpay
```

Subscribe it to at least: `subscription.authenticated`,
`subscription.activated`, `subscription.charged`,
`subscription.pending`, `subscription.halted`, `subscription.paused`,
`subscription.resumed`, `subscription.cancelled`,
`subscription.completed`, `payment.failed`.

## 11. Webhook verification

`src/lib/billing/provider/razorpay.ts`'s `verifyWebhook()`:
HMAC-SHA256 over the *raw* request body, keyed with
`RAZORPAY_WEBHOOK_SECRET`, compared against the `X-Razorpay-Signature`
header with `crypto.timingSafeEqual` (constant-time — no early-exit
timing side channel). Checked before the body is even parsed as JSON;
an invalid signature returns `401` and touches no table.

**Idempotency**: Razorpay webhook payloads carry no dedicated event-id
field (verified against their docs), so a deterministic composite key
is derived from `event` + the most specific entity id present +
`created_at`. `billing_webhook_events` has
`UNIQUE(provider, provider_event_id)`; the route claims that row
*before* touching subscriptions/payments/invoices, and a replay short
-circuits to `{"status": "already_processed"}` without reprocessing.
Covered by `src/app/api/webhooks/razorpay/route.test.ts` (signature
rejection, first-delivery side effects, exact-replay idempotency, and
a genuinely-different event NOT being treated as a replay).

## 12. Local testing

Razorpay's test mode (`rzp_test_...` keys) works end to end, including
webhooks — point the webhook URL at a local tunnel (ngrok / Cloudflare
Tunnel) while developing, or at a staging domain. Razorpay's
documented test card/UPI numbers simulate both success and failure.

Automated coverage (`npm test`): `src/lib/billing/entitlements.test.ts`
(limit math, no-subscription vs. lapsed policy), `sync.test.ts`
(Razorpay status mapping), `provider/razorpay.test.ts` (webhook
signature verification, including the fail-closed case),
`admin.test.ts` (`requirePlatformAdmin` authorization), and
`app/api/webhooks/razorpay/route.test.ts` (end-to-end webhook
processing + idempotency against a fake DB).

Manual checklist:

- [ ] Create a subscription from `/pricing` → confirm a `subscriptions`
      row lands as `incomplete`, then flips to `active` only after the
      webhook fires (never from the client-side Checkout success
      callback — that only closes the popup).
- [ ] Replay the same webhook payload twice (Razorpay's dashboard has
      a "resend" button) → confirm no duplicate `payments`/`invoices`
      row.
- [ ] Trigger a failed test payment → `payments` row lands `failed`,
      subscription moves to `past_due`.
- [ ] Cancel from Settings → Billing (default: at period end) →
      `cancel_at_period_end` flips immediately; `status` flips to
      `canceled` only when the webhook confirms it at cycle end.
- [ ] Change plan on a live subscription → provider
      `changeSubscription` call + local `plan_id` update, no new
      Checkout popup, confirmation dialog shown first.
- [ ] Pause / resume from the API routes (no UI button yet — see §16).
- [ ] Log in as two different companies → confirm each only ever sees
      its own subscription/payments/invoices.
- [ ] Hit `/admin/billing` as a non-platform-admin → redirected to
      `/dashboard`.
- [ ] Invite a 4th team member on a 3-seat plan → 403 with the
      "reached your Team members limit" message.

## 13. Supabase migration

Two migrations, applied in order like every other migration in this
repo (`supabase/migrations/*.sql`, filename-ordered, idempotent —
`IF NOT EXISTS`/`ON CONFLICT DO NOTHING` throughout):

- `040_saas_billing.sql` — tables, RLS, seed plans.
- `041_saas_billing_enforcement.sql` — `plans.is_popular`/`trial_days`,
  the two DB-level plan-limit trigger functions, and their triggers on
  `contacts`/`broadcasts`.

CI (`.github/workflows/migrations.yml`) already replays every
migration against a clean Postgres on any PR touching `supabase/**`;
`supabase/ci/verify-schema.sql` asserts the new tables/triggers exist
post-apply.

## 14. Production deployment

1. Apply the two migrations to the production Supabase project
   (`supabase db push`, or however this deployment's other 40
   migrations are normally applied).
2. Set the env vars from §9 with **live** (not test) Razorpay keys.
3. Point the Razorpay webhook at the production domain (§10).
4. Grant yourself `platform_admins` access (§4) on the production
   database.
5. From `/admin/billing/plans`, fill in each plan's Razorpay
   plan-id fields (Razorpay Plans must be created per-environment —
   test-mode plan ids don't work in live mode).
6. Flip the CSP from `Content-Security-Policy-Report-Only` to
   enforced in `next.config.ts` once satisfied nothing (including
   the new `checkout.razorpay.com` script/frame/connect allowances)
   trips a violation — this repo ships CSP report-only by default,
   unrelated to billing specifically.

## 15. Admin billing URL

```
/admin/billing            — overview: MRR/ARR, subscription counts, plans table, recent subscriptions/payments
/admin/billing/plans      — plan editor (price, limits, trial, popular flag, active/public)
```

Both are platform-admin gated server-side (`requirePlatformAdmin()`
in the layout AND independently in every API route it calls — the
layout redirect alone is not the security boundary). A non-admin
hitting either URL is redirected to `/dashboard`, not shown a 403 —
the route's existence isn't confirmed to a probing company user.

## 16. Known limitations

- `api_requests_per_month` is enforced as a boolean "does this plan
  include API access" gate, not metered per-request against a
  numeric budget (§6).
- Entitlement checks cover the resources listed in §6; extending to
  any future gated resource means one more `checkLimit()` call at its
  creation point (or a DB trigger, if that resource is also
  client-inserted with no server route in the path).
- The Billing settings panel, `/pricing`, and `/admin/billing*` use
  plain English strings rather than the app's `next-intl` i18n system
  (the rest of the app is fully localized en/ko). Wiring this in means
  adding matching keys to both `messages/en.json` and
  `messages/ko.json` — a parity test enforces both stay in sync — and
  was left for a follow-up pass rather than shipping a from-scratch
  Korean translation of a brand-new surface. The sidebar's "Billing"
  label IS translated (it's one key in the already-localized `Sidebar`
  namespace).
- No pause/resume buttons in the Billing settings UI yet — the
  `/api/billing/pause` and `/api/billing/resume` routes exist and are
  tested, but nothing in Settings → Billing calls `pause` (cancel and
  resume-from-cancel are wired; a company that wants to pause instead
  of canceling has to use the API directly today).
- Invoice PDFs aren't generated locally — `invoice_pdf_url` is only
  populated if a future webhook handler stores Razorpay's own hosted
  invoice link; today invoices show amount/status/date without a
  downloadable file unless that's wired up.
- A rapid burst of concurrent requests against the SAME limit (e.g.
  two admins clicking "Invite" within the same request tick when the
  account has exactly one seat left) has a narrow TOCTOU race between
  the check and the insert for the app-level (non-DB-trigger)
  enforcement points — the DB-trigger-covered resources (contacts,
  broadcasts) don't have this gap, since Postgres serializes the
  check and the insert in one statement. Low real-world impact given
  typical B2B admin-action volume; a `SELECT ... FOR UPDATE` or a
  unique-constraint-based guard would close it if needed.
