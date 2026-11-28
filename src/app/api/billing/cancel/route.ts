// POST /api/billing/cancel — cancel the account's live subscription.
// Admin+ only. Default is cancel_at_period_end (access continues
// until the paid period runs out, per Phase 10's CANCELED semantics);
// pass { immediate: true } to end access right away.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/billing/admin-client';
import { getPaymentProvider } from '@/lib/billing/provider';
import { syncSubscriptionFromProvider } from '@/lib/billing/sync';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(`billing:cancel:${ctx.accountId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as { immediate?: unknown } | null;
    const immediate = body?.immediate === true;

    const db = supabaseAdmin();
    const { data: sub, error } = await db
      .from('subscriptions')
      .select('*')
      .eq('account_id', ctx.accountId)
      .in('status', ['trialing', 'active', 'past_due', 'paused'])
      .maybeSingle();

    if (error) {
      console.error('[billing cancel] lookup failed:', error);
      return NextResponse.json({ error: 'Failed to load subscription' }, { status: 500 });
    }
    if (!sub || !sub.provider_subscription_id) {
      return NextResponse.json({ error: 'No active subscription to cancel' }, { status: 404 });
    }

    const provider = getPaymentProvider();
    try {
      await provider.cancelSubscription(sub.provider_subscription_id, !immediate);
    } catch (err) {
      console.error('[billing cancel] provider cancel failed:', err);
      return NextResponse.json({ error: 'Failed to cancel with payment provider' }, { status: 502 });
    }

    if (immediate) {
      await syncSubscriptionFromProvider(db, {
        providerSubscriptionId: sub.provider_subscription_id,
        status: 'canceled',
        canceledNow: true,
      });
    } else {
      // Access continues until current_period_end; the webhook flips
      // status to 'canceled' when Razorpay actually ends it at cycle
      // end. Mark the intent now so the UI can say "cancels on <date>".
      const { error: flagErr } = await db
        .from('subscriptions')
        .update({ cancel_at_period_end: true })
        .eq('id', sub.id);
      if (flagErr) console.error('[billing cancel] flag update failed:', flagErr);
    }

    return NextResponse.json({ status: 'ok' });
  } catch (err) {
    return toErrorResponse(err);
  }
}
