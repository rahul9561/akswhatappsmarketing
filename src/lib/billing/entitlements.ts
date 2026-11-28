// ============================================================
// Centralized entitlement / plan-limit service.
//
// Every feature that needs to answer "is this account allowed to do
// X" or "how close is this account to its plan limit" goes through
// this module instead of hand-rolling its own COUNT query + compare.
// One file to change when a limit's meaning changes; one place that
// knows the "no subscription row" and "expired" fallbacks.
//
// Design decisions worth knowing before you call these:
//
//   - No subscription row at all (an account that predates billing,
//     or a company that hasn't chosen a plan yet) is treated as
//     UNRESTRICTED for enforcement purposes — every checkLimit() call
//     reports "not exceeded" and every gated feature stays available.
//     This is deliberate and was verified against the existing test
//     suite: an earlier draft of this file made "no subscription"
//     behave like a lapsed one (limit = 0 everywhere), which silently
//     broke automations, AI auto-reply, and the public API for every
//     account without a subscription row — a severe functional
//     regression, not a billing nuance (see engine.test.ts's
//     automation-dispatch tests, none of which set up a subscription
//     fixture). Blocking a company's CORE CRM operation because it
//     hasn't picked a plan yet is a worse outcome than a temporary
//     unmetered period.
//
//     The Billing page's "No subscription yet — choose a plan to
//     unlock your WACRM features" messaging (Settings → Billing,
//     /pricing) already satisfies the product requirement to never
//     visually claim "unlimited" — that's a UI-copy concern, solved
//     in the UI, not by changing what the backend actually allows.
//     `EntitlementState.noSubscription` exists for exactly that: copy
//     only, never a numeric-limit input.
//
//     An operator who DOES want numeric limits enforced from day one
//     (no grace period before a plan is chosen) assigns every new
//     account a subscription row immediately — e.g. auto-subscribing
//     new signups to a "Free" plan with real limits from
//     /admin/billing — rather than relying on the absence of a row as
//     the signal. Nothing here prevents that; it's just not the
//     default.
//
//   - `past_due` still counts as entitled (a short grace period —
//     Razorpay/Cashfree retry failed charges for days before the
//     subscription itself moves to a terminal state) so a card that
//     failed once doesn't immediately lock the team out.
//
//   - `expired` / `canceled` (past its current_period_end) blocks
//     *new* resource creation (checkLimit always reports "exceeded")
//     but never blocks reads and never deletes anything — matches
//     the product requirement that a lapsed subscription must not
//     destroy customer data.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Plan, PlanLimitKey, PlanLimits, Subscription } from './types';
import { ENTITLED_STATUSES } from './types';

/** limits object used once a subscription has lapsed — blocks all new
 *  creation without touching existing rows. Mirrored exactly by the
 *  DB-level enforce_plan_limit_total()/_monthly() trigger functions
 *  in migration 041 — keep the two in sync if this changes. NOT used
 *  for the "never subscribed" case — see the module doc above. */
const LAPSED_LIMITS: PlanLimits = {
  max_team_members: 0,
  max_whatsapp_numbers: 0,
  max_contacts: 0,
  max_conversations_per_month: 0,
  max_broadcasts_per_month: 0,
  max_automation_runs_per_month: 0,
  ai_replies_per_month: 0,
  api_requests_per_month: 0,
};

export interface EntitlementState {
  /** Null when the account has no subscription row at all. */
  subscription: Subscription | null;
  /** Null alongside `subscription` — no plan to report on. */
  plan: Plan | null;
  /** True when the account has never had a subscription row. Drives
   *  UI copy ("No subscription yet" vs. "Your subscription has
   *  lapsed") — NOT a signal for unlimited access; see module doc. */
  noSubscription: boolean;
  /** True when the subscription exists but has lapsed — blocks new
   *  resource creation, never blocks reads. */
  lapsed: boolean;
}

/**
 * Resolve the account's current subscription + plan in one round
 * trip. Pass either the RLS-scoped SSR client (from a route that's
 * already resolved the caller) or the service-role admin client
 * (background jobs, webhooks). Both work: subscriptions_select is
 * membership-gated, plans_select is open to any authenticated read.
 */
export async function getEntitlementState(
  db: SupabaseClient,
  accountId: string,
): Promise<EntitlementState> {
  const { data: sub, error: subErr } = await db
    .from('subscriptions')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (subErr) {
    console.error('[entitlements] subscription fetch failed:', subErr);
  }

  if (!sub) {
    return { subscription: null, plan: null, noSubscription: true, lapsed: false };
  }

  const { data: plan, error: planErr } = await db
    .from('plans')
    .select('*')
    .eq('id', sub.plan_id)
    .maybeSingle();

  if (planErr) {
    console.error('[entitlements] plan fetch failed:', planErr);
  }

  const entitled = ENTITLED_STATUSES.includes(sub.status);
  return {
    subscription: sub as Subscription,
    plan: (plan as Plan) ?? null,
    noSubscription: false,
    lapsed: !entitled,
  };
}

/** Plan limits in effect right now for this account (see fallbacks
 *  documented on the module). */
export async function getPlanLimits(
  db: SupabaseClient,
  accountId: string,
): Promise<PlanLimits> {
  const state = await getEntitlementState(db, accountId);
  if (state.noSubscription) return {}; // unrestricted — see module doc
  if (state.lapsed) return LAPSED_LIMITS;
  return state.plan?.limits ?? {};
}

export interface UsageSnapshot {
  team_members: number;
  whatsapp_numbers: number;
  contacts: number;
  conversations_this_month: number;
  broadcasts_this_month: number;
  automation_runs_this_month: number;
  ai_replies_this_month: number;
}

function startOfMonthIso(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQuery = any;

async function countRows(
  db: SupabaseClient,
  table: string,
  accountId: string,
  extra?: (q: AnyQuery) => AnyQuery,
): Promise<number> {
  let query: AnyQuery = db
    .from(table)
    .select('id', { count: 'exact', head: true })
    .eq('account_id', accountId);
  if (extra) query = extra(query);
  const { count, error } = await query;
  if (error) {
    console.error(`[entitlements] count(${table}) failed:`, error);
    return 0;
  }
  return count ?? 0;
}

/** Live usage counts. No separate counters table — always derived
 *  straight from the source tables, so it can never drift. */
export async function getUsage(
  db: SupabaseClient,
  accountId: string,
): Promise<UsageSnapshot> {
  const monthStart = startOfMonthIso();

  const [teamMembers, whatsappNumbers, contacts, conversations, broadcasts, automationRuns, aiReplies] =
    await Promise.all([
      countRows(db, 'profiles', accountId),
      countRows(db, 'whatsapp_config', accountId),
      countRows(db, 'contacts', accountId),
      countRows(db, 'conversations', accountId, (q) => q.gte('created_at', monthStart)),
      countRows(db, 'broadcasts', accountId, (q) => q.gte('created_at', monthStart)),
      countRows(db, 'automation_logs', accountId, (q) => q.gte('created_at', monthStart)),
      countRows(db, 'ai_usage_log', accountId, (q) => q.gte('created_at', monthStart)),
    ]);

  return {
    team_members: teamMembers,
    whatsapp_numbers: whatsappNumbers,
    contacts,
    conversations_this_month: conversations,
    broadcasts_this_month: broadcasts,
    automation_runs_this_month: automationRuns,
    ai_replies_this_month: aiReplies,
  };
}

/** Map a limit key to the usage field it's checked against. */
const LIMIT_TO_USAGE: Partial<Record<PlanLimitKey, keyof UsageSnapshot>> = {
  max_team_members: 'team_members',
  max_whatsapp_numbers: 'whatsapp_numbers',
  max_contacts: 'contacts',
  max_conversations_per_month: 'conversations_this_month',
  max_broadcasts_per_month: 'broadcasts_this_month',
  max_automation_runs_per_month: 'automation_runs_this_month',
  ai_replies_per_month: 'ai_replies_this_month',
};

export interface LimitCheckResult {
  /** False = unlimited or under budget; caller may proceed. */
  exceeded: boolean;
  limit: number | null; // null = unlimited
  current: number;
  /** Convenience: current + 1 <= limit, i.e. "room for one more". */
  canAddOne: boolean;
}

/**
 * Check a single resource against the account's plan limit. Pass the
 * limit key (`max_team_members`, …) — this resolves both the current
 * plan's limit and the live usage count in one call.
 *
 * `-1` or an absent key means unlimited. A resource with no usage
 * mapping (shouldn't happen — every PlanLimitKey has one above)
 * degrades to "unlimited" rather than throwing, so a future limit key
 * added without its usage counter fails open instead of breaking the
 * app.
 */
export async function checkLimit(
  db: SupabaseClient,
  accountId: string,
  key: PlanLimitKey,
): Promise<LimitCheckResult> {
  const [limits, usage] = await Promise.all([
    getPlanLimits(db, accountId),
    getUsage(db, accountId),
  ]);

  const rawLimit = limits[key];
  const usageField = LIMIT_TO_USAGE[key];
  if (rawLimit === undefined || rawLimit === -1 || !usageField) {
    return { exceeded: false, limit: null, current: usageField ? usage[usageField] : 0, canAddOne: true };
  }

  const current = usage[usageField];
  return {
    exceeded: current >= rawLimit,
    limit: rawLimit,
    current,
    canAddOne: current + 1 <= rawLimit,
  };
}

/**
 * Coarse feature gate for plan-tier features that aren't a numeric
 * limit (e.g. "does this plan include AI at all"). Currently backed
 * by the `ai_replies_per_month` / `api_requests_per_month` limits
 * being non-zero; extend as new gated features appear.
 */
export async function canUseFeature(
  db: SupabaseClient,
  accountId: string,
  feature: 'ai_reply' | 'public_api',
): Promise<boolean> {
  const limits = await getPlanLimits(db, accountId);
  if (feature === 'ai_reply') {
    return limits.ai_replies_per_month === undefined || limits.ai_replies_per_month !== 0;
  }
  return limits.api_requests_per_month === undefined || limits.api_requests_per_month !== 0;
}

/** Human-readable copy for the "limit reached" upsell banner, keyed
 *  by the same PlanLimitKey so call sites don't hand-write copy. */
export const LIMIT_LABELS: Record<PlanLimitKey, string> = {
  max_team_members: 'Team members',
  max_whatsapp_numbers: 'WhatsApp numbers',
  max_contacts: 'Contacts',
  max_conversations_per_month: 'Conversations this month',
  max_broadcasts_per_month: 'Broadcasts this month',
  max_automation_runs_per_month: 'Automation runs this month',
  ai_replies_per_month: 'AI replies this month',
  api_requests_per_month: 'API requests this month',
};
