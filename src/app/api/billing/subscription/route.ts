// GET /api/billing/subscription — current plan, subscription, and
// live usage for the caller's account. Any member (viewer+) can read
// this; only admin+ can act on it (checkout/cancel/resume routes).

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { getEntitlementState, getPlanLimits, getUsage } from '@/lib/billing/entitlements';

export async function GET() {
  try {
    const ctx = await getCurrentAccount();

    const [state, usage, limits] = await Promise.all([
      getEntitlementState(ctx.supabase, ctx.accountId),
      getUsage(ctx.supabase, ctx.accountId),
      getPlanLimits(ctx.supabase, ctx.accountId),
    ]);

    return NextResponse.json({
      subscription: state.subscription,
      plan: state.plan,
      // `noSubscription` drives UI copy only ("No subscription yet" vs.
      // "Your subscription has lapsed") — it does NOT mean unlimited
      // access. `limits` already reflects the real (zeroed) caps in
      // both cases; see src/lib/billing/entitlements.ts's module doc.
      noSubscription: state.noSubscription,
      lapsed: state.lapsed,
      limits,
      usage,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
