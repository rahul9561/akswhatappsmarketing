import { describe, it, expect } from 'vitest';
import {
  checkLimit,
  getPlanLimits,
  getUsage,
  canUseFeature,
  LIMIT_LABELS,
} from './entitlements';
import type { PlanLimitKey } from './types';

// ============================================================
// Minimal fake Supabase client — mirrors the same "awaitable at any
// point in the chain" shape used in src/lib/ai/auto-reply.test.ts and
// src/lib/auth/api-context.test.ts, since entitlements.ts's
// countRows() awaits straight off `.eq()`/`.gte()` with no terminal
// `.maybeSingle()` call.
// ============================================================

interface FakeDbConfig {
  /** subscriptions table: null = no subscription row ever. */
  subscription: {
    status: string;
    plan_id: string;
    created_at?: string;
  } | null;
  /** plans table, keyed by id. */
  plans: Record<string, { limits: Record<string, number> }>;
  /** Row counts per table, for getUsage()'s countRows(). */
  counts: Partial<Record<string, number>>;
}

function chainable(resolved: unknown) {
  const chain: Record<string, unknown> = {
    select: () => chain,
    eq: () => chain,
    gte: () => chain,
    order: () => chain,
    limit: () => chain,
    maybeSingle: () => Promise.resolve(resolved),
    single: () => Promise.resolve(resolved),
    then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(resolved).then(onFulfilled, onRejected),
  };
  return chain;
}

function fakeDb(config: FakeDbConfig) {
  return {
    from(table: string) {
      if (table === 'subscriptions') {
        return chainable({
          data: config.subscription
            ? { ...config.subscription, created_at: config.subscription.created_at ?? new Date().toISOString() }
            : null,
          error: null,
        });
      }
      if (table === 'plans') {
        return {
          select: () => ({
            eq: (_col: string, id: string) => ({
              maybeSingle: () =>
                Promise.resolve({ data: config.plans[id] ?? null, error: null }),
            }),
          }),
        };
      }
      // Every countRows() target table.
      return chainable({ count: config.counts[table] ?? 0, error: null });
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any;
}

const PLAN_ID = 'plan-business';

describe('getPlanLimits', () => {
  it('is unrestricted when the account has never subscribed', async () => {
    const db = fakeDb({ subscription: null, plans: {}, counts: {} });
    const limits = await getPlanLimits(db, 'acct-1');
    expect(limits).toEqual({});
  });

  it('returns the plan limits for an active subscription', async () => {
    const db = fakeDb({
      subscription: { status: 'active', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { max_contacts: 100 } } },
      counts: {},
    });
    const limits = await getPlanLimits(db, 'acct-1');
    expect(limits).toEqual({ max_contacts: 100 });
  });

  it('zeroes every limit once a subscription has lapsed (canceled)', async () => {
    const db = fakeDb({
      subscription: { status: 'canceled', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { max_contacts: 100 } } },
      counts: {},
    });
    const limits = await getPlanLimits(db, 'acct-1');
    expect(limits.max_contacts).toBe(0);
    expect(limits.max_team_members).toBe(0);
  });

  it('treats past_due as still entitled (grace period)', async () => {
    const db = fakeDb({
      subscription: { status: 'past_due', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { max_contacts: 50 } } },
      counts: {},
    });
    const limits = await getPlanLimits(db, 'acct-1');
    expect(limits.max_contacts).toBe(50);
  });
});

describe('checkLimit', () => {
  const KEY: PlanLimitKey = 'max_contacts';

  it('reports not exceeded when under budget', async () => {
    const db = fakeDb({
      subscription: { status: 'active', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { max_contacts: 10 } } },
      counts: { contacts: 3 },
    });
    const result = await checkLimit(db, 'acct-1', KEY);
    expect(result).toEqual({ exceeded: false, limit: 10, current: 3, canAddOne: true });
  });

  it('reports exceeded once usage meets the limit', async () => {
    const db = fakeDb({
      subscription: { status: 'active', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { max_contacts: 3 } } },
      counts: { contacts: 3 },
    });
    const result = await checkLimit(db, 'acct-1', KEY);
    expect(result.exceeded).toBe(true);
    expect(result.canAddOne).toBe(false);
  });

  it('treats -1 as unlimited regardless of usage', async () => {
    const db = fakeDb({
      subscription: { status: 'active', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { max_contacts: -1 } } },
      counts: { contacts: 999_999 },
    });
    const result = await checkLimit(db, 'acct-1', KEY);
    expect(result).toEqual({ exceeded: false, limit: null, current: 999_999, canAddOne: true });
  });

  it('treats a missing limit key as unlimited', async () => {
    const db = fakeDb({
      subscription: { status: 'active', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: {} } },
      counts: { contacts: 5 },
    });
    const result = await checkLimit(db, 'acct-1', KEY);
    expect(result.exceeded).toBe(false);
    expect(result.limit).toBeNull();
  });

  it('blocks new creation once the subscription has lapsed, even under a would-be-fine count', async () => {
    const db = fakeDb({
      subscription: { status: 'expired', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { max_contacts: 1000 } } },
      counts: { contacts: 0 },
    });
    const result = await checkLimit(db, 'acct-1', KEY);
    expect(result.exceeded).toBe(true);
    expect(result.limit).toBe(0);
  });

  it('never blocks an account that has no subscription at all', async () => {
    const db = fakeDb({ subscription: null, plans: {}, counts: { contacts: 50_000 } });
    const result = await checkLimit(db, 'acct-1', KEY);
    expect(result.exceeded).toBe(false);
  });
});

describe('canUseFeature', () => {
  it('allows public_api when the plan has a nonzero (or unset) budget', async () => {
    const db = fakeDb({
      subscription: { status: 'active', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { api_requests_per_month: 5000 } } },
      counts: {},
    });
    expect(await canUseFeature(db, 'acct-1', 'public_api')).toBe(true);
  });

  it('blocks public_api when the plan explicitly sets it to 0', async () => {
    const db = fakeDb({
      subscription: { status: 'active', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { api_requests_per_month: 0 } } },
      counts: {},
    });
    expect(await canUseFeature(db, 'acct-1', 'public_api')).toBe(false);
  });

  it('blocks public_api once the subscription has lapsed', async () => {
    const db = fakeDb({
      subscription: { status: 'canceled', plan_id: PLAN_ID },
      plans: { [PLAN_ID]: { limits: { api_requests_per_month: 5000 } } },
      counts: {},
    });
    expect(await canUseFeature(db, 'acct-1', 'public_api')).toBe(false);
  });
});

describe('getUsage', () => {
  it('derives every field from a live count, never a stored counter', async () => {
    const db = fakeDb({
      subscription: null,
      plans: {},
      counts: {
        profiles: 4,
        whatsapp_config: 1,
        contacts: 120,
        conversations: 30,
        broadcasts: 2,
        automation_logs: 9,
        ai_usage_log: 15,
      },
    });
    const usage = await getUsage(db, 'acct-1');
    expect(usage).toEqual({
      team_members: 4,
      whatsapp_numbers: 1,
      contacts: 120,
      conversations_this_month: 30,
      broadcasts_this_month: 2,
      automation_runs_this_month: 9,
      ai_replies_this_month: 15,
    });
  });
});

describe('LIMIT_LABELS', () => {
  it('has a human label for every PlanLimitKey', () => {
    const keys: PlanLimitKey[] = [
      'max_team_members',
      'max_whatsapp_numbers',
      'max_contacts',
      'max_conversations_per_month',
      'max_broadcasts_per_month',
      'max_automation_runs_per_month',
      'ai_replies_per_month',
      'api_requests_per_month',
    ];
    for (const key of keys) {
      expect(LIMIT_LABELS[key]).toBeTruthy();
    }
  });
});
