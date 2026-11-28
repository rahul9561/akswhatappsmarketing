// GET /api/admin/billing/overview — platform-wide SaaS metrics.
// Platform-admin only (requirePlatformAdmin). Uses the service-role
// client deliberately — this is the one place in the app that's
// SUPPOSED to see every company's billing data at once; every other
// billing route stays account-scoped.

import { NextResponse } from 'next/server';

import { requirePlatformAdmin, toErrorResponse } from '@/lib/billing/admin';
import { supabaseAdmin } from '@/lib/billing/admin-client';

export async function GET() {
  try {
    await requirePlatformAdmin();
    const db = supabaseAdmin();

    // Two-step fetch (subscriptions, then their plans) rather than a
    // PostgREST embedded join — avoids the FK schema-cache staleness
    // failure mode already documented in src/lib/auth/account.ts and
    // src/hooks/use-auth.tsx (issue #294).
    const [{ count: totalCompanies }, { data: liveSubs, error: subsErr }, { count: failedPayments }, { count: canceledSubs }] =
      await Promise.all([
        db.from('accounts').select('id', { count: 'exact', head: true }),
        db
          .from('subscriptions')
          .select('id, status, billing_cycle, plan_id')
          .in('status', ['active', 'trialing', 'past_due']),
        db.from('payments').select('id', { count: 'exact', head: true }).eq('status', 'failed'),
        db.from('subscriptions').select('id', { count: 'exact', head: true }).eq('status', 'canceled'),
      ]);

    if (subsErr) {
      console.error('[admin/billing/overview] subscriptions fetch error:', subsErr);
    }

    const planIds = [...new Set((liveSubs ?? []).map((s) => s.plan_id))];
    const { data: plans } = planIds.length
      ? await db.from('plans').select('id, price_monthly, price_yearly').in('id', planIds)
      : { data: [] as { id: string; price_monthly: number; price_yearly: number }[] };
    const planById = new Map((plans ?? []).map((p) => [p.id, p]));

    let mrr = 0;
    for (const s of liveSubs ?? []) {
      const plan = planById.get(s.plan_id);
      if (!plan) continue;
      mrr += s.billing_cycle === 'yearly' ? plan.price_yearly / 12 : plan.price_monthly;
    }

    return NextResponse.json({
      totalCompanies: totalCompanies ?? 0,
      activeSubscriptions: (liveSubs ?? []).filter((s) => s.status === 'active').length,
      trialingSubscriptions: (liveSubs ?? []).filter((s) => s.status === 'trialing').length,
      pastDueSubscriptions: (liveSubs ?? []).filter((s) => s.status === 'past_due').length,
      canceledSubscriptions: canceledSubs ?? 0,
      failedPayments: failedPayments ?? 0,
      mrr: Math.round(mrr),
      arr: Math.round(mrr * 12),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
