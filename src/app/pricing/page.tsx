'use client';

// ============================================================
// /pricing — public SaaS pricing page.
//
// Loads plans from Supabase (via /api/plans, unauthenticated) rather
// than hardcoding prices in the component — an admin editing a price
// in /admin/billing changes what renders here immediately.
//
// A signed-out visitor sees "Get started" → /signup. A signed-in
// admin/owner sees "View plans" / "Upgrade" / "Downgrade", which post
// to /api/billing/checkout and open Razorpay Checkout for a brand-new
// subscription (upgrades/downgrades on an EXISTING subscription
// change in place server-side — Razorpay prorates, no popup needed,
// but still asks for confirmation since it changes what the company
// is billed going forward).
//
// NOTE: this page and the Settings → Billing panel use plain English
// strings rather than next-intl's t() — see the note in
// billing-settings.tsx for why.
// ============================================================

import { useEffect, useState } from 'react';
import Link from 'next/link';
import Script from 'next/script';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Check, Loader2, Sparkles } from 'lucide-react';

import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { createClient } from '@/lib/supabase/client';
import type { Plan } from '@/lib/billing/types';

declare global {
  interface Window {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Razorpay: any;
  }
}

function fmtMoney(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(
      amount,
    );
  } catch {
    return `${currency} ${amount}`;
  }
}

/** % saved paying yearly vs. 12x the monthly price. 0 if there's
 *  nothing to save (or the plan is free). */
function yearlySavingsPct(plan: Plan): number {
  const monthlyTotal = plan.price_monthly * 12;
  if (monthlyTotal <= 0) return 0;
  const savings = monthlyTotal - plan.price_yearly;
  return Math.max(0, Math.round((savings / monthlyTotal) * 100));
}

export default function PricingPage() {
  const router = useRouter();
  const [plans, setPlans] = useState<Plan[]>([]);
  const [loading, setLoading] = useState(true);
  const [yearly, setYearly] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [currentPlan, setCurrentPlan] = useState<Plan | null>(null);
  const [checkoutPlanId, setCheckoutPlanId] = useState<string | null>(null);
  // Upgrade/downgrade on an EXISTING subscription is confirmed before
  // it's sent to the server — it changes what the company is billed
  // going forward, unlike a brand-new subscription (which already has
  // the Razorpay payment popup itself as an explicit confirmation step).
  const [confirmPlan, setConfirmPlan] = useState<Plan | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/plans', { cache: 'no-store' });
        if (res.ok) {
          const payload = (await res.json()) as { plans: Plan[] };
          setPlans(payload.plans);
        }
      } finally {
        setLoading(false);
      }
    })();

    (async () => {
      const supabase = createClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (!user) return;
      setSignedIn(true);
      try {
        const res = await fetch('/api/billing/subscription', { cache: 'no-store' });
        if (res.ok) {
          const payload = await res.json();
          setCurrentPlan(payload.plan ?? null);
          if (payload.subscription?.billing_cycle === 'yearly') setYearly(true);
        }
      } catch {
        // Non-fatal — page still renders the catalog.
      }
    })();
  }, []);

  async function startCheckout(plan: Plan) {
    setCheckoutPlanId(plan.id);
    try {
      const res = await fetch('/api/billing/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: plan.id, billingCycle: yearly ? 'yearly' : 'monthly' }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 403) {
          toast.error('Only an account admin or owner can change the plan.');
        } else {
          toast.error(payload.error || 'Failed to start checkout');
        }
        return;
      }

      if (payload.mode === 'changed') {
        // Upgrade/downgrade on an existing subscription — the server
        // already confirmed the change with the payment provider, no
        // popup needed. Same "back to Billing" landing as a brand-new
        // checkout, so the flow feels consistent either way.
        toast.success(`Plan changed to ${plan.name}`);
        router.push('/settings?tab=billing');
        return;
      }

      // mode === 'checkout' — open Razorpay Checkout for the new
      // subscription's first payment. The popup closing successfully
      // only means the customer completed the form; the subscription
      // itself only becomes active once the webhook (server-verified)
      // confirms the charge — see /api/webhooks/razorpay. We still
      // redirect to Billing so the company can watch it land.
      if (!window.Razorpay) {
        toast.error('Payment SDK failed to load — refresh and try again');
        return;
      }
      const rzp = new window.Razorpay({
        key: payload.keyId,
        subscription_id: payload.providerSubscriptionId,
        name: 'wacrm',
        description: `${plan.name} — ${yearly ? 'yearly' : 'monthly'}`,
        theme: { color: '#111827' },
        handler: () => {
          toast.success('Payment received — your plan will activate shortly.');
          router.push('/settings?tab=billing');
        },
        modal: {
          ondismiss: () => {
            toast.info('Checkout closed');
          },
        },
      });
      rzp.open();
    } catch (err) {
      console.error('[pricing] checkout error:', err);
      toast.error('Something went wrong starting checkout');
    } finally {
      setCheckoutPlanId(null);
    }
  }

  function handlePlanClick(plan: Plan) {
    // Changing an existing subscription needs confirmation; starting a
    // fresh one goes straight to the Razorpay popup (which is its own
    // confirmation step).
    if (currentPlan) {
      setConfirmPlan(plan);
      return;
    }
    void startCheckout(plan);
  }

  const isUpgrade = (plan: Plan) =>
    !!currentPlan && plan.price_monthly > currentPlan.price_monthly;

  return (
    <div className="bg-background min-h-screen">
      <Script src="https://checkout.razorpay.com/v1/checkout.js" strategy="lazyOnload" />

      <header className="border-border border-b">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <Link href="/" className="text-foreground text-lg font-bold">
            wacrm
          </Link>
          {!signedIn && (
            <div className="flex items-center gap-3">
              <Link href="/login" className={buttonVariants({ variant: 'ghost' })}>
                Log in
              </Link>
              <Link href="/signup" className={buttonVariants({})}>
                Sign up
              </Link>
            </div>
          )}
          {signedIn && (
            <Link href="/settings?tab=billing" className={buttonVariants({ variant: 'outline' })}>
              Manage billing
            </Link>
          )}
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-14">
        <div className="text-center">
          <h1 className="text-foreground text-3xl font-bold tracking-tight sm:text-4xl">
            Choose the right plan for your business
          </h1>
          <p className="text-muted-foreground mx-auto mt-3 max-w-xl">
            Flexible plans for teams of every size. Upgrade or change your plan whenever you need.
          </p>

          <div className="mt-6 inline-flex items-center gap-1 rounded-full border border-border p-1">
            <button
              onClick={() => setYearly(false)}
              className={`rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${!yearly ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
            >
              Monthly
            </button>
            <button
              onClick={() => setYearly(true)}
              className={`rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${yearly ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
            >
              Yearly
            </button>
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-16">
            <Loader2 className="text-primary size-6 animate-spin" />
          </div>
        ) : plans.length === 0 ? (
          <Card className="mt-12">
            <CardContent className="py-10 text-center text-sm text-muted-foreground">
              No plans are published yet. Check back soon.
            </CardContent>
          </Card>
        ) : (
          <div className="mt-12 grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            {plans.map((plan) => {
              const isCurrent = currentPlan?.id === plan.id;
              const price = yearly ? plan.price_yearly : plan.price_monthly;
              const savings = yearlySavingsPct(plan);
              return (
                <Card
                  key={plan.id}
                  className={
                    plan.is_popular
                      ? 'border-primary shadow-lg shadow-primary/10'
                      : isCurrent
                        ? 'border-primary'
                        : undefined
                  }
                >
                  <CardContent className="flex h-full flex-col gap-4 p-6">
                    {plan.is_popular && (
                      <span className="bg-primary text-primary-foreground -mt-2 -mr-2 inline-flex w-fit items-center gap-1 self-start rounded-full px-2.5 py-1 text-[10px] font-semibold tracking-wide uppercase">
                        <Sparkles className="size-3" />
                        Most popular
                      </span>
                    )}
                    <div>
                      <h2 className="text-foreground text-lg font-semibold">{plan.name}</h2>
                      <p className="text-muted-foreground mt-1 text-sm">{plan.description}</p>
                    </div>
                    <div>
                      <span className="text-foreground text-3xl font-bold">{fmtMoney(price, plan.currency)}</span>
                      <span className="text-muted-foreground text-sm">/{yearly ? 'year' : 'month'}</span>
                      {yearly && savings > 0 && (
                        <span className="ml-2 inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                          Save {savings}%
                        </span>
                      )}
                    </div>
                    <ul className="flex-1 space-y-2">
                      {plan.features.map((f) => (
                        <li key={f} className="text-foreground flex items-start gap-2 text-sm">
                          <Check className="mt-0.5 size-4 shrink-0 text-emerald-500" />
                          {f}
                        </li>
                      ))}
                    </ul>
                    {isCurrent ? (
                      <Button disabled variant="outline">
                        Current plan ✓
                      </Button>
                    ) : signedIn ? (
                      <Button onClick={() => handlePlanClick(plan)} disabled={checkoutPlanId === plan.id}>
                        {checkoutPlanId === plan.id ? (
                          <Loader2 className="size-4 animate-spin" />
                        ) : null}
                        {!currentPlan
                          ? `Choose ${plan.name}`
                          : isUpgrade(plan)
                            ? `Upgrade to ${plan.name}`
                            : `Downgrade to ${plan.name}`}
                      </Button>
                    ) : (
                      <Link href="/signup" className={buttonVariants({})}>
                        Get started
                      </Link>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </main>

      {/* Confirm dialog — only shown when changing an EXISTING
          subscription (a brand-new one confirms via the Razorpay
          popup itself). */}
      <Dialog open={!!confirmPlan} onOpenChange={(open) => !open && setConfirmPlan(null)}>
        <DialogContent className="border-border bg-popover sm:max-w-md">
          {confirmPlan && (
            <>
              <DialogHeader>
                <DialogTitle className="text-popover-foreground">
                  {isUpgrade(confirmPlan) ? 'Upgrade' : 'Downgrade'} to {confirmPlan.name}?
                </DialogTitle>
                <DialogDescription className="text-muted-foreground">
                  {isUpgrade(confirmPlan)
                    ? `You'll be billed ${fmtMoney(yearly ? confirmPlan.price_yearly : confirmPlan.price_monthly, confirmPlan.currency)} / ${yearly ? 'year' : 'month'} going forward. Razorpay prorates the difference for the current billing period automatically.`
                    : `Your plan will change to ${confirmPlan.name} at ${fmtMoney(yearly ? confirmPlan.price_yearly : confirmPlan.price_monthly, confirmPlan.currency)} / ${yearly ? 'year' : 'month'}. Some features or limits may be reduced.`}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button
                  variant="outline"
                  className="border-border text-muted-foreground hover:bg-muted"
                  onClick={() => setConfirmPlan(null)}
                >
                  Cancel
                </Button>
                <Button
                  disabled={checkoutPlanId === confirmPlan.id}
                  onClick={() => {
                    const plan = confirmPlan;
                    setConfirmPlan(null);
                    void startCheckout(plan);
                  }}
                >
                  {checkoutPlanId === confirmPlan.id ? <Loader2 className="size-4 animate-spin" /> : null}
                  Confirm {isUpgrade(confirmPlan) ? 'upgrade' : 'downgrade'}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
