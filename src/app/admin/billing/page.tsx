'use client';

// ============================================================
// /admin/billing — platform operator's SaaS billing dashboard.
//
// Aggregate metrics + every company's subscription/payment, across
// ALL accounts — the one screen in the app that's deliberately NOT
// tenant-scoped. Gated server-side by the layout (requirePlatformAdmin)
// and again by every API route this page calls.
// ============================================================

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Loader2, Settings2 } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

interface Overview {
  totalCompanies: number;
  activeSubscriptions: number;
  trialingSubscriptions: number;
  pastDueSubscriptions: number;
  canceledSubscriptions: number;
  failedPayments: number;
  mrr: number;
  arr: number;
}

interface SubRow {
  id: string;
  status: string;
  billing_cycle: 'monthly' | 'yearly';
  current_period_end: string | null;
  created_at: string;
  account: { id: string; name: string } | null;
  plan: {
    id: string;
    name: string;
    slug: string;
    price_monthly: number;
    price_yearly: number;
    currency: string;
  } | null;
}

interface PayRow {
  id: string;
  amount: number;
  currency: string;
  status: string;
  created_at: string;
  account: { id: string; name: string } | null;
}

interface PlanRow {
  id: string;
  name: string;
  price_monthly: number;
  price_yearly: number;
  currency: string;
  is_active: boolean;
}

const LIVE_SUB_STATUSES = new Set(['trialing', 'active', 'past_due']);

function fmtMoney(amount: number, currency = 'INR'): string {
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

export default function AdminBillingPage() {
  const [overview, setOverview] = useState<Overview | null>(null);
  const [subs, setSubs] = useState<SubRow[]>([]);
  const [payments, setPayments] = useState<PayRow[]>([]);
  const [plans, setPlans] = useState<PlanRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      try {
        const [ov, sr, pr, plr] = await Promise.all([
          fetch('/api/admin/billing/overview', { cache: 'no-store' }),
          fetch('/api/admin/billing/subscriptions', { cache: 'no-store' }),
          fetch('/api/admin/billing/payments', { cache: 'no-store' }),
          fetch('/api/admin/billing/plans', { cache: 'no-store' }),
        ]);
        if (ov.ok) setOverview(await ov.json());
        if (sr.ok) setSubs((await sr.json()).subscriptions ?? []);
        if (pr.ok) setPayments((await pr.json()).payments ?? []);
        if (plr.ok) setPlans((await plr.json()).plans ?? []);
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  // Subscriber counts per plan, derived from the subscriptions list
  // already fetched above rather than a separate query — only "live"
  // (billable) statuses count as an active subscriber.
  const subscriberCountByPlan = new Map<string, number>();
  for (const s of subs) {
    if (!s.plan || !LIVE_SUB_STATUSES.has(s.status)) continue;
    subscriberCountByPlan.set(s.plan.id, (subscriberCountByPlan.get(s.plan.id) ?? 0) + 1);
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Loader2 className="text-primary size-6 animate-spin" />
      </div>
    );
  }

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-foreground text-2xl font-bold tracking-tight">Billing overview</h1>
          <p className="text-muted-foreground mt-1 text-sm">Platform-wide subscriptions and revenue.</p>
        </div>
        <Link href="/admin/billing/plans" className={buttonVariants({ variant: 'outline' })}>
          <Settings2 className="size-4" />
          Manage plans
        </Link>
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
        {[
          ['Companies', overview?.totalCompanies ?? 0],
          ['Active subs', overview?.activeSubscriptions ?? 0],
          ['Trialing', overview?.trialingSubscriptions ?? 0],
          ['Past due', overview?.pastDueSubscriptions ?? 0],
          ['Canceled', overview?.canceledSubscriptions ?? 0],
          ['Failed payments', overview?.failedPayments ?? 0],
        ].map(([label, value]) => (
          <Card key={label as string}>
            <CardContent className="p-4">
              <p className="text-muted-foreground text-xs">{label}</p>
              <p className="text-foreground mt-1 text-xl font-semibold">{value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <CardContent className="p-4">
            <p className="text-muted-foreground text-xs">Monthly recurring revenue</p>
            <p className="text-foreground mt-1 text-2xl font-bold">{fmtMoney(overview?.mrr ?? 0)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <p className="text-muted-foreground text-xs">Yearly revenue (ARR)</p>
            <p className="text-foreground mt-1 text-2xl font-bold">{fmtMoney(overview?.arr ?? 0)}</p>
          </CardContent>
        </Card>
      </div>

      <div>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-foreground text-sm font-semibold">Plans</h2>
          <Link href="/admin/billing/plans" className="text-primary text-xs font-medium hover:underline">
            Edit plans →
          </Link>
        </div>
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Plan</TableHead>
                  <TableHead>Monthly price</TableHead>
                  <TableHead>Yearly price</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Subscribers</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {plans.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell>{p.name}</TableCell>
                    <TableCell>{fmtMoney(p.price_monthly, p.currency)}</TableCell>
                    <TableCell>{fmtMoney(p.price_yearly, p.currency)}</TableCell>
                    <TableCell>
                      <Badge
                        className={
                          p.is_active
                            ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                            : 'bg-muted text-muted-foreground'
                        }
                      >
                        {p.is_active ? 'Active' : 'Inactive'}
                      </Badge>
                    </TableCell>
                    <TableCell>{subscriberCountByPlan.get(p.id) ?? 0}</TableCell>
                  </TableRow>
                ))}
                {plans.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-muted-foreground text-center py-6">
                      No plans yet
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>

      <div>
        <h2 className="text-foreground mb-3 text-sm font-semibold">Subscriptions</h2>
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Company</TableHead>
                  <TableHead>Plan</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Cycle</TableHead>
                  <TableHead>Amount</TableHead>
                  <TableHead>Next billing</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {subs.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell>{s.account?.name ?? s.id}</TableCell>
                    <TableCell>{s.plan?.name ?? '—'}</TableCell>
                    <TableCell>
                      <Badge className="bg-muted text-muted-foreground">{s.status}</Badge>
                    </TableCell>
                    <TableCell className="capitalize">{s.billing_cycle}</TableCell>
                    <TableCell>
                      {s.plan
                        ? fmtMoney(
                            s.billing_cycle === 'yearly' ? s.plan.price_yearly : s.plan.price_monthly,
                            s.plan.currency,
                          )
                        : '—'}
                    </TableCell>
                    <TableCell>{fmtDate(s.current_period_end)}</TableCell>
                  </TableRow>
                ))}
                {subs.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={6} className="text-muted-foreground text-center py-6">
                      No subscriptions yet
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>

      <div>
        <h2 className="text-foreground mb-3 text-sm font-semibold">Recent payments</h2>
        <Card>
          <CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Company</TableHead>
                  <TableHead>Amount</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Date</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {payments.map((p) => (
                  <TableRow key={p.id}>
                    <TableCell>{p.account?.name ?? p.id}</TableCell>
                    <TableCell>{fmtMoney(p.amount, p.currency)}</TableCell>
                    <TableCell>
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
                    </TableCell>
                    <TableCell>{fmtDate(p.created_at)}</TableCell>
                  </TableRow>
                ))}
                {payments.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={4} className="text-muted-foreground text-center py-6">
                      No payments yet
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
