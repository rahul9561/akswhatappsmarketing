'use client';

// ============================================================
// BillingSettings — Settings → Billing & plan
//
// Shows the company's current plan, usage against plan limits,
// payment history, invoices, and billing/tax details. Any member can
// view (read-only); admin+ can act (upgrade, cancel, resume, edit
// billing details) — gated by <RequireRole min="admin"> here and by
// the corresponding API routes + RLS on the server.
//
// NOTE: this panel and /pricing/page.tsx use plain English strings
// rather than next-intl's t() — the rest of the app is fully
// localized (en/ko), but wiring a new SaaS-billing surface into that
// system is left as a follow-up so this feature could ship without a
// from-scratch Korean translation pass. See the PR description.
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { CreditCard, ExternalLink, Loader2, ReceiptText } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RequireRole } from '@/components/auth/require-role';
import { useAuth } from '@/hooks/use-auth';
import { SettingsPanelHead } from './settings-panel-head';
import type {
  BillingDetails,
  Plan,
  PlanLimitKey,
  Subscription,
} from '@/lib/billing/types';
import { LIMIT_LABELS } from '@/lib/billing/entitlements';

interface SubscriptionResponse {
  subscription: Subscription | null;
  plan: Plan | null;
  /** No subscription row has ever existed for this account. Copy-only
   *  signal — `limits` already reflects the real (zeroed) caps, see
   *  src/lib/billing/entitlements.ts. */
  noSubscription: boolean;
  lapsed: boolean;
  limits: Record<string, number>;
  usage: Record<string, number>;
}

interface PaymentRow {
  id: string;
  amount: number;
  currency: string;
  status: string;
  method: string | null;
  paid_at: string | null;
  created_at: string;
  provider_payment_id: string | null;
}

interface InvoiceRow {
  id: string;
  invoice_number: string;
  amount: number;
  tax: number;
  total: number;
  currency: string;
  status: string;
  invoice_url: string | null;
  invoice_pdf_url: string | null;
  issued_at: string | null;
  created_at: string;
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

function fmtDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

const STATUS_BADGE: Record<string, { label: string; className: string }> = {
  active: { label: 'Active ✓', className: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' },
  trialing: { label: 'Trial', className: 'bg-blue-500/10 text-blue-600 dark:text-blue-400' },
  past_due: { label: 'Payment issue', className: 'bg-amber-500/10 text-amber-600 dark:text-amber-400' },
  paused: { label: 'Paused', className: 'bg-muted text-muted-foreground' },
  canceled: { label: 'Canceled', className: 'bg-muted text-muted-foreground' },
  expired: { label: 'Expired', className: 'bg-destructive/10 text-destructive' },
  incomplete: { label: 'Incomplete', className: 'bg-muted text-muted-foreground' },
};

const LIMIT_KEYS: PlanLimitKey[] = [
  'max_team_members',
  'max_whatsapp_numbers',
  'max_contacts',
  'max_conversations_per_month',
  'max_broadcasts_per_month',
  'max_automation_runs_per_month',
  'ai_replies_per_month',
];

const USAGE_FIELD_BY_LIMIT: Record<string, string> = {
  max_team_members: 'team_members',
  max_whatsapp_numbers: 'whatsapp_numbers',
  max_contacts: 'contacts',
  max_conversations_per_month: 'conversations_this_month',
  max_broadcasts_per_month: 'broadcasts_this_month',
  max_automation_runs_per_month: 'automation_runs_this_month',
  ai_replies_per_month: 'ai_replies_this_month',
};

export function BillingSettings() {
  const { canEditSettings } = useAuth();
  const [data, setData] = useState<SubscriptionResponse | null>(null);
  const [payments, setPayments] = useState<PaymentRow[]>([]);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);

  const load = useCallback(async () => {
    try {
      const [subRes, payRes, invRes] = await Promise.all([
        fetch('/api/billing/subscription', { cache: 'no-store' }),
        fetch('/api/billing/payments', { cache: 'no-store' }),
        fetch('/api/billing/invoices', { cache: 'no-store' }),
      ]);
      if (subRes.ok) setData(await subRes.json());
      if (payRes.ok) setPayments((await payRes.json()).payments ?? []);
      if (invRes.ok) setInvoices((await invRes.json()).invoices ?? []);
    } catch (err) {
      console.error('[BillingSettings] load error:', err);
      toast.error('Could not load billing information');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleCancel(immediate: boolean) {
    setActing(true);
    try {
      const res = await fetch('/api/billing/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ immediate }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || 'Failed to cancel subscription');
        return;
      }
      toast.success(immediate ? 'Subscription canceled' : 'Your subscription will cancel at the end of the billing period');
      await load();
    } finally {
      setActing(false);
    }
  }

  async function handleResume() {
    setActing(true);
    try {
      const res = await fetch('/api/billing/resume', { method: 'POST' });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || 'Failed to resume subscription');
        return;
      }
      toast.success(payload.message || 'Subscription resumed');
      await load();
    } finally {
      setActing(false);
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="text-primary size-6 animate-spin" />
      </div>
    );
  }

  const sub = data?.subscription ?? null;
  const plan = data?.plan ?? null;
  const usage = data?.usage ?? {};
  const limits = data?.limits ?? {};
  const badge = sub ? STATUS_BADGE[sub.status] : null;

  return (
    <section className="animate-in fade-in-50 space-y-6 duration-200">
      <SettingsPanelHead
        title="Billing & plan"
        description="Your company's subscription to this CRM — plan, usage, payment history, and invoices."
        action={
          <RequireRole min="admin">
            {/* Anchor styled with buttonVariants rather than <Button
                asChild> — the wacrm Button is the Base UI
                ButtonPrimitive, no Radix-style asChild slot (see the
                same note in invite-member-dialog.tsx). */}
            <Link href="/pricing" className={buttonVariants({ variant: 'outline' })}>
              <CreditCard className="size-4" />
              {sub ? 'Manage plan' : 'View plans'}
            </Link>
          </RequireRole>
        }
      />

      {/* Current plan */}
      <Card>
        <CardContent className="space-y-4 p-5">
          {data?.noSubscription ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="text-foreground font-medium">No subscription yet</p>
                <p className="text-muted-foreground mt-0.5 text-sm">
                  Choose a plan to unlock your WACRM features.
                </p>
              </div>
              <RequireRole min="admin">
                <Link href="/pricing" className={buttonVariants({})}>
                  View plans
                </Link>
              </RequireRole>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-foreground text-lg font-semibold">{plan?.name ?? 'Unknown plan'}</h3>
                    {badge && <Badge className={badge.className}>{badge.label}</Badge>}
                  </div>
                  <p className="text-muted-foreground mt-1 text-sm">
                    {plan
                      ? fmtMoney(
                          sub?.billing_cycle === 'yearly' ? plan.price_yearly : plan.price_monthly,
                          plan.currency,
                        ) + (sub?.billing_cycle === 'yearly' ? ' / year' : ' / month')
                      : null}
                  </p>
                  {sub?.current_period_end && (
                    <p className="text-muted-foreground mt-1 text-xs">
                      {sub.cancel_at_period_end
                        ? `Cancels on ${fmtDate(sub.current_period_end)}`
                        : `Next billing date: ${fmtDate(sub.current_period_end)}`}
                    </p>
                  )}
                  {data?.lapsed && (
                    <p className="mt-2 text-xs font-medium text-destructive">
                      This subscription has lapsed. Paid features are restricted until you resubscribe — your
                      data is safe and nothing has been deleted.
                    </p>
                  )}
                </div>

                <RequireRole min="admin">
                  <div className="flex shrink-0 flex-wrap gap-2">
                    <Link href="/pricing" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                      Manage plan
                    </Link>
                    {sub && ['active', 'trialing', 'past_due'].includes(sub.status) && !sub.cancel_at_period_end && (
                      <Button variant="outline" size="sm" disabled={acting} onClick={() => handleCancel(false)}>
                        Cancel plan
                      </Button>
                    )}
                    {sub?.cancel_at_period_end && (
                      <Button variant="outline" size="sm" disabled={acting} onClick={handleResume}>
                        Resume plan
                      </Button>
                    )}
                  </div>
                </RequireRole>
              </div>

              {/* Usage — pulled from the same centralized entitlement/
                  usage service (GET /api/billing/subscription →
                  src/lib/billing/entitlements.ts) every server-side
                  limit check uses, so this can never show a number the
                  enforcement logic disagrees with. */}
              <div className="border-border grid gap-3 border-t pt-4 sm:grid-cols-2">
                {LIMIT_KEYS.map((key) => {
                  const limitValue = limits[key];
                  const usageField = USAGE_FIELD_BY_LIMIT[key];
                  const current = usage[usageField] ?? 0;
                  const unlimited = limitValue === undefined || limitValue === -1;
                  const pct = unlimited ? 0 : Math.min(100, (current / Math.max(limitValue, 1)) * 100);
                  // AI usage reads as a percentage-of-budget ("70%")
                  // rather than a raw count — the number that matters
                  // to a company watching its shared AI budget.
                  const asPercent = key === 'ai_replies_per_month' && !unlimited;
                  return (
                    <div key={key}>
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">{LIMIT_LABELS[key]}</span>
                        <span className="text-foreground font-medium">
                          {asPercent
                            ? `${Math.round(pct)}%`
                            : `${current.toLocaleString()} ${unlimited ? '' : `/ ${limitValue.toLocaleString()}`}`}
                          {unlimited ? ' (unlimited)' : ''}
                        </span>
                      </div>
                      {!unlimited && (
                        <div className="bg-muted mt-1.5 h-1.5 w-full overflow-hidden rounded-full">
                          <div
                            className={`h-full rounded-full ${pct >= 100 ? 'bg-destructive' : pct >= 80 ? 'bg-amber-500' : 'bg-primary'}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Billing details */}
      <RequireRole min="admin" fallback={null}>
        <BillingDetailsForm />
      </RequireRole>

      {/* Payment history */}
      <div>
        <h3 className="text-foreground mb-2 text-sm font-semibold">Payment history</h3>
        {payments.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center py-8 text-center">
              <CreditCard className="text-muted-foreground size-5" />
              <p className="text-muted-foreground mt-2 text-sm">No payments yet</p>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="p-0">
              <ul className="divide-border divide-y">
                {payments.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
                    <div>
                      <p className="text-foreground font-medium">{fmtMoney(p.amount, p.currency)}</p>
                      <p className="text-muted-foreground text-xs">
                        {fmtDate(p.paid_at ?? p.created_at)}
                        {p.method ? ` · ${p.method}` : ''}
                      </p>
                    </div>
                    <Badge
                      className={
                        p.status === 'captured'
                          ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                          : p.status === 'failed'
                            ? 'bg-destructive/10 text-destructive'
                            : 'bg-muted text-muted-foreground'
                      }
                    >
                      {p.status}
                    </Badge>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Invoices */}
      <div>
        <h3 className="text-foreground mb-2 text-sm font-semibold">Invoices</h3>
        {invoices.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center py-8 text-center">
              <ReceiptText className="text-muted-foreground size-5" />
              <p className="text-muted-foreground mt-2 text-sm">No invoices yet</p>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="p-0">
              <ul className="divide-border divide-y">
                {invoices.map((inv) => (
                  <li key={inv.id} className="flex items-center justify-between gap-4 px-4 py-3 text-sm">
                    <div>
                      <p className="text-foreground font-mono font-medium">{inv.invoice_number}</p>
                      <p className="text-muted-foreground text-xs">
                        {fmtDate(inv.issued_at ?? inv.created_at)} · {fmtMoney(inv.total, inv.currency)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge className={inv.status === 'paid' ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : 'bg-muted text-muted-foreground'}>
                        {inv.status}
                      </Badge>
                      {(inv.invoice_pdf_url || inv.invoice_url) && (
                        <a
                          href={inv.invoice_pdf_url || inv.invoice_url || '#'}
                          target="_blank"
                          rel="noreferrer"
                          className={buttonVariants({ variant: 'outline', size: 'sm' })}
                        >
                          <ExternalLink className="size-3.5" />
                          Download
                        </a>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
      </div>

      {!canEditSettings && (
        <p className="text-muted-foreground text-xs">
          Ask an account admin to change your plan or billing details.
        </p>
      )}
    </section>
  );
}

function BillingDetailsForm() {
  const [details, setDetails] = useState<BillingDetails | null>(null);
  const [form, setForm] = useState({
    companyName: '',
    billingEmail: '',
    billingAddress: '',
    gstin: '',
    taxId: '',
  });
  const [saving, setSaving] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/billing/details', { cache: 'no-store' });
        if (res.ok) {
          const payload = (await res.json()) as { details: BillingDetails | null };
          setDetails(payload.details);
          if (payload.details) {
            setForm({
              companyName: payload.details.company_name ?? '',
              billingEmail: payload.details.billing_email ?? '',
              billingAddress: payload.details.billing_address ?? '',
              gstin: payload.details.gstin ?? '',
              taxId: payload.details.tax_id ?? '',
            });
          }
        }
      } finally {
        setLoaded(true);
      }
    })();
  }, []);

  async function handleSave() {
    setSaving(true);
    try {
      const res = await fetch('/api/billing/details', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || 'Failed to save billing details');
        return;
      }
      toast.success('Billing details saved');
    } finally {
      setSaving(false);
    }
  }

  if (!loaded) return null;

  return (
    <Card>
      <CardContent className="space-y-4 p-5">
        <div>
          <h3 className="text-foreground text-sm font-semibold">Billing details</h3>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Used on invoices. Separate from your personal profile.
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Company name</Label>
            <Input
              value={form.companyName}
              onChange={(e) => setForm((f) => ({ ...f, companyName: e.target.value }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Billing email</Label>
            <Input
              type="email"
              value={form.billingEmail}
              onChange={(e) => setForm((f) => ({ ...f, billingEmail: e.target.value }))}
            />
          </div>
          <div className="space-y-1.5 sm:col-span-2">
            <Label className="text-muted-foreground">Billing address</Label>
            <Input
              value={form.billingAddress}
              onChange={(e) => setForm((f) => ({ ...f, billingAddress: e.target.value }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">GSTIN (optional)</Label>
            <Input value={form.gstin} onChange={(e) => setForm((f) => ({ ...f, gstin: e.target.value }))} />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Tax ID (optional)</Label>
            <Input value={form.taxId} onChange={(e) => setForm((f) => ({ ...f, taxId: e.target.value }))} />
          </div>
        </div>
        <div className="flex justify-end">
          <Button onClick={handleSave} disabled={saving}>
            {saving ? <Loader2 className="size-4 animate-spin" /> : null}
            Save billing details
          </Button>
        </div>
        {details === null && <p className="text-muted-foreground text-xs">Not set yet.</p>}
      </CardContent>
    </Card>
  );
}
