// POST /api/billing/resume — undo a pending cancel_at_period_end, or
// resume a paused subscription. Admin+ only.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/billing/admin-client';
import { getPaymentProvider } from '@/lib/billing/provider';
import { syncSubscriptionFromProvider } from '@/lib/billing/sync';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST() {
  try {
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(`billing:resume:${ctx.accountId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const db = supabaseAdmin();
    const { data: sub, error } = await db
      .from('subscriptions')
      .select('*')
      .eq('account_id', ctx.accountId)
      .in('status', ['active', 'past_due', 'paused'])
      .maybeSingle();

    if (error) {
      console.error('[billing resume] lookup failed:', error);
      return NextResponse.json({ error: 'Failed to load subscription' }, { status: 500 });
    }
    if (!sub) {
      return NextResponse.json({ error: 'No subscription to resume' }, { status: 404 });
    }

    // Pending cancel-at-period-end: just clear the flag, nothing to
    // call at the provider (the subscription never actually stopped).
    if (sub.cancel_at_period_end && sub.status !== 'paused') {
      const { error: clearErr } = await db
        .from('subscriptions')
        .update({ cancel_at_period_end: false })
        .eq('id', sub.id);
      if (clearErr) {
        console.error('[billing resume] clear flag failed:', clearErr);
        return NextResponse.json({ error: 'Failed to resume subscription' }, { status: 500 });
      }
      return NextResponse.json({ status: 'ok' });
    }

    // Actually paused at the provider.
    if (!sub.provider_subscription_id) {
      return NextResponse.json({ error: 'Subscription has no provider reference' }, { status: 409 });
    }
    const provider = getPaymentProvider();
    if (!provider.resumeSubscription) {
      // Documented limitation (see docs/billing.md) — implement the
      // safest supported behavior rather than faking a resume: tell
      // the operator exactly what to do instead of silently no-op'ing.
      return NextResponse.json(
        {
          error: `The ${provider.name} provider does not support programmatic resume. Resume this subscription from the provider's dashboard, or contact support.`,
        },
        { status: 501 },
      );
    }

    let providerSub;
    try {
      providerSub = await provider.resumeSubscription(sub.provider_subscription_id);
    } catch (err) {
      console.error('[billing resume] provider resume failed:', err);
      return NextResponse.json({ error: 'Failed to resume with payment provider' }, { status: 502 });
    }

    await syncSubscriptionFromProvider(db, {
      providerSubscriptionId: sub.provider_subscription_id,
      status: 'active',
      currentPeriodStart: providerSub.currentPeriodStart,
      currentPeriodEnd: providerSub.currentPeriodEnd,
    });

    return NextResponse.json({ status: 'ok' });
  } catch (err) {
    return toErrorResponse(err);
  }
}
