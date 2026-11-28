// POST /api/billing/pause — pause a live subscription (no billing
// while paused). Admin+ only. Razorpay supports this natively; a
// provider that doesn't implements no `pauseSubscription` and this
// route reports 501 rather than faking the behavior (Phase 7).

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/billing/admin-client';
import { getPaymentProvider } from '@/lib/billing/provider';
import { syncSubscriptionFromProvider } from '@/lib/billing/sync';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST() {
  try {
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(`billing:pause:${ctx.accountId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const db = supabaseAdmin();
    const { data: sub, error } = await db
      .from('subscriptions')
      .select('*')
      .eq('account_id', ctx.accountId)
      .in('status', ['active', 'trialing', 'past_due'])
      .maybeSingle();

    if (error) {
      console.error('[billing pause] lookup failed:', error);
      return NextResponse.json({ error: 'Failed to load subscription' }, { status: 500 });
    }
    if (!sub || !sub.provider_subscription_id) {
      return NextResponse.json({ error: 'No active subscription to pause' }, { status: 404 });
    }

    const provider = getPaymentProvider();
    if (!provider.pauseSubscription) {
      return NextResponse.json(
        { error: `The ${provider.name} provider does not support programmatic pause.` },
        { status: 501 },
      );
    }

    try {
      await provider.pauseSubscription(sub.provider_subscription_id);
    } catch (err) {
      console.error('[billing pause] provider pause failed:', err);
      return NextResponse.json({ error: 'Failed to pause with payment provider' }, { status: 502 });
    }

    // Optimistic local flip — the webhook's subscription.paused event
    // will confirm/re-assert this once Razorpay processes it, same
    // pattern as the cancel route's cancel_at_period_end flag.
    await syncSubscriptionFromProvider(db, {
      providerSubscriptionId: sub.provider_subscription_id,
      status: 'paused',
    });

    return NextResponse.json({ status: 'ok' });
  } catch (err) {
    return toErrorResponse(err);
  }
}
