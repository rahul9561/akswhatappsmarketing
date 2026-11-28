// ============================================================
// POST /api/billing/checkout
//
// Starts (or changes) a company's subscription. This is the ONLY
// place a subscription row is created from a request — never trust a
// client-posted plan price or status; we look the plan up server-side
// by id and read its price/provider-plan-id straight from the DB.
//
// Two outcomes, both server-decided from the account's current
// subscription state (never from anything the client asserts):
//   - No live subscription yet → create one at the provider, store a
//     local row in 'incomplete' status, return the provider
//     subscription id for Razorpay Checkout.js to collect payment on.
//     The row only becomes 'active' via the webhook once Razorpay
//     confirms the charge.
//   - A live subscription already exists → this is an upgrade/
//     downgrade/cycle-change: call the provider's change-plan API on
//     the SAME provider subscription and update the local plan
//     pointer. No new payment popup — Razorpay prorates automatically.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/billing/admin-client';
import { getPaymentProvider } from '@/lib/billing/provider';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';
import type { BillingCycle } from '@/lib/billing/types';

const LIVE_STATUSES = ['trialing', 'active', 'past_due', 'paused', 'incomplete'];

export async function POST(request: Request) {
  try {
    // Billing is an account-wide, financially consequential action —
    // same bar as the other settings-class writes (whatsapp_config,
    // message_templates): admin or owner only.
    const ctx = await requireRole('admin');

    const limit = checkRateLimit(`billing:checkout:${ctx.accountId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as {
      planId?: unknown;
      billingCycle?: unknown;
    } | null;

    const planId = typeof body?.planId === 'string' ? body.planId : null;
    const billingCycle: BillingCycle = body?.billingCycle === 'yearly' ? 'yearly' : 'monthly';
    if (!planId) {
      return NextResponse.json({ error: "'planId' is required" }, { status: 400 });
    }

    // Server-resolved plan — price and provider plan id come from the
    // DB, never from the request body.
    const { data: plan, error: planErr } = await ctx.supabase
      .from('plans')
      .select('*')
      .eq('id', planId)
      .eq('is_active', true)
      .maybeSingle();

    if (planErr || !plan) {
      return NextResponse.json({ error: 'Plan not found' }, { status: 404 });
    }

    const providerPlanId =
      billingCycle === 'yearly' ? plan.provider_plan_id_yearly : plan.provider_plan_id_monthly;
    if (!providerPlanId) {
      return NextResponse.json(
        { error: 'This plan is not yet available for purchase — contact support' },
        { status: 400 },
      );
    }

    const db = supabaseAdmin();
    const provider = getPaymentProvider();

    const { data: existing, error: existingErr } = await db
      .from('subscriptions')
      .select('*')
      .eq('account_id', ctx.accountId)
      .in('status', LIVE_STATUSES)
      .maybeSingle();

    if (existingErr) {
      console.error('[billing checkout] existing subscription lookup failed:', existingErr);
      return NextResponse.json({ error: 'Failed to load billing state' }, { status: 500 });
    }

    // ---- Case 1: upgrade / downgrade / cycle change on a LIVE sub ----
    if (existing && existing.status !== 'incomplete' && existing.provider_subscription_id) {
      try {
        await provider.changeSubscription(existing.provider_subscription_id, providerPlanId);
      } catch (err) {
        console.error('[billing checkout] provider changeSubscription failed:', err);
        return NextResponse.json({ error: 'Failed to change plan with payment provider' }, { status: 502 });
      }

      const { error: updateErr } = await db
        .from('subscriptions')
        .update({ plan_id: plan.id, billing_cycle: billingCycle })
        .eq('id', existing.id);
      if (updateErr) {
        console.error('[billing checkout] local plan update failed:', updateErr);
        return NextResponse.json({ error: 'Failed to record plan change' }, { status: 500 });
      }

      return NextResponse.json({ mode: 'changed', subscriptionId: existing.id });
    }

    // ---- Case 1b: a prior checkout was abandoned (incomplete, but a
    // provider subscription already exists) — hand back the SAME
    // provider subscription id instead of creating a second one
    // (the partial unique index on account_id would reject a second
    // live row anyway).
    if (existing && existing.status === 'incomplete' && existing.provider_subscription_id) {
      return NextResponse.json({
        mode: 'checkout',
        subscriptionId: existing.id,
        providerSubscriptionId: existing.provider_subscription_id,
        keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
      });
    }

    // ---- Case 2: brand-new subscription ----
    const { data: profile } = await ctx.supabase
      .from('profiles')
      .select('email, full_name')
      .eq('user_id', ctx.userId)
      .maybeSingle();

    // Trial eligibility: the plan offers one AND this account has
    // NEVER had a subscription row of any status before (so canceling
    // and resubscribing doesn't grant a second trial). Implemented by
    // deferring the provider's first charge (start_at) rather than a
    // separate un-billed local state — the provider stays the single
    // source of truth for when billing actually starts.
    let trialEndsAt: string | null = null;
    let startAtUnix: number | undefined;
    if (plan.trial_days > 0) {
      const { count: priorSubCount } = await db
        .from('subscriptions')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', ctx.accountId);
      if ((priorSubCount ?? 0) === 0) {
        const trialEndMs = Date.now() + plan.trial_days * 24 * 60 * 60 * 1000;
        trialEndsAt = new Date(trialEndMs).toISOString();
        startAtUnix = Math.floor(trialEndMs / 1000);
      }
    }

    let providerCustomerId = existing?.provider_customer_id ?? null;
    if (!providerCustomerId) {
      try {
        const customer = await provider.createCustomer({
          accountId: ctx.accountId,
          email: profile?.email ?? '',
          name: profile?.full_name || ctx.account.name,
        });
        providerCustomerId = customer.id;
      } catch (err) {
        console.error('[billing checkout] provider createCustomer failed:', err);
        return NextResponse.json({ error: 'Failed to create billing customer' }, { status: 502 });
      }
    }

    let providerSub;
    try {
      providerSub = await provider.createSubscription({
        customerId: providerCustomerId,
        providerPlanId,
        notes: { account_id: ctx.accountId },
        startAt: startAtUnix,
      });
    } catch (err) {
      console.error('[billing checkout] provider createSubscription failed:', err);
      return NextResponse.json({ error: 'Failed to start subscription with payment provider' }, { status: 502 });
    }

    const { data: row, error: insertErr } = await db
      .from('subscriptions')
      .insert({
        account_id: ctx.accountId,
        plan_id: plan.id,
        // Optimistic initial state — the webhook (subscription.
        // authenticated for a trial, subscription.activated/charged
        // otherwise) is what actually confirms and can override this.
        // Showing "Trial" immediately (rather than "Incomplete" until
        // the webhook lands) matches how the rest of the checkout flow
        // updates the UI ahead of server confirmation elsewhere.
        status: trialEndsAt ? 'trialing' : 'incomplete',
        billing_cycle: billingCycle,
        provider: provider.name,
        provider_customer_id: providerCustomerId,
        provider_subscription_id: providerSub.id,
        trial_ends_at: trialEndsAt,
        current_period_end: trialEndsAt,
      })
      .select('id')
      .single();

    if (insertErr || !row) {
      console.error('[billing checkout] local subscription insert failed:', insertErr);
      return NextResponse.json({ error: 'Failed to record subscription' }, { status: 500 });
    }

    return NextResponse.json({
      mode: 'checkout',
      subscriptionId: row.id,
      providerSubscriptionId: providerSub.id,
      keyId: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
