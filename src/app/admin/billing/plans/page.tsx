'use client';

// ============================================================
// /admin/billing/plans — the plan editor. This is what makes prices
// "configurable from the admin panel rather than hardcoded" (Phase 4):
// every price/limit shown anywhere in the app (settings, /pricing)
// reads from the `plans` table this page writes to.
// ============================================================

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { ArrowLeft, Loader2, Plus, Save } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type { Plan, PlanLimitKey } from '@/lib/billing/types';

const LIMIT_KEYS: PlanLimitKey[] = [
  'max_team_members',
  'max_whatsapp_numbers',
  'max_contacts',
  'max_conversations_per_month',
  'max_broadcasts_per_month',
  'max_automation_runs_per_month',
  'ai_replies_per_month',
  'api_requests_per_month',
];

export default function AdminPlansPage() {
  const [plans, setPlans] = useState<Plan[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/billing/plans', { cache: 'no-store' });
      if (res.ok) {
        const payload = (await res.json()) as { plans: Plan[] };
        setPlans(payload.plans ?? []);
      }
    } catch (err) {
      console.error('[AdminPlansPage] load error:', err);
      toast.error('Failed to load plans');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function createPlan() {
    const slug = prompt('New plan slug (e.g. "growth"):');
    if (!slug) return;
    const res = await fetch('/api/admin/billing/plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, name: slug, isActive: false, isPublic: false }),
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(payload.error || 'Failed to create plan');
      return;
    }
    toast.success('Plan created — edit its details below');
    await load();
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Loader2 className="text-primary size-6 animate-spin" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <Link href="/admin/billing" className="text-muted-foreground inline-flex items-center gap-1 text-sm">
            <ArrowLeft className="size-3.5" />
            Billing overview
          </Link>
          <h1 className="text-foreground mt-1 text-2xl font-bold tracking-tight">Plans</h1>
        </div>
        <Button onClick={createPlan}>
          <Plus className="size-4" />
          New plan
        </Button>
      </div>

      <div className="space-y-4">
        {plans.map((plan) => (
          <PlanEditor key={plan.id} plan={plan} onSaved={load} />
        ))}
      </div>
    </div>
  );
}

function PlanEditor({ plan, onSaved }: { plan: Plan; onSaved: () => void }) {
  const [form, setForm] = useState({
    name: plan.name,
    description: plan.description ?? '',
    priceMonthly: plan.price_monthly,
    priceYearly: plan.price_yearly,
    currency: plan.currency,
    features: plan.features.join('\n'),
    limits: { ...plan.limits },
    providerPlanIdMonthly: plan.provider_plan_id_monthly ?? '',
    providerPlanIdYearly: plan.provider_plan_id_yearly ?? '',
    isActive: plan.is_active,
    isPublic: plan.is_public,
    isPopular: plan.is_popular,
    trialDays: plan.trial_days,
    sortOrder: plan.sort_order,
  });
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      const res = await fetch(`/api/admin/billing/plans/${plan.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...form,
          features: form.features.split('\n').map((f) => f.trim()).filter(Boolean),
        }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(payload.error || 'Failed to save plan');
        return;
      }
      toast.success(`${form.name} saved`);
      onSaved();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardContent className="space-y-4 p-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="text-foreground text-sm font-semibold">{plan.slug}</h3>
            {!plan.is_active && <Badge className="bg-muted text-muted-foreground">Inactive</Badge>}
            {plan.is_active && !plan.is_public && <Badge className="bg-muted text-muted-foreground">Hidden</Badge>}
          </div>
          <Button size="sm" onClick={save} disabled={saving}>
            {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
            Save
          </Button>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Name</Label>
            <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Currency</Label>
            <Input value={form.currency} onChange={(e) => setForm((f) => ({ ...f, currency: e.target.value }))} />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Price — monthly</Label>
            <Input
              type="number"
              value={form.priceMonthly}
              onChange={(e) => setForm((f) => ({ ...f, priceMonthly: Number(e.target.value) }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Price — yearly</Label>
            <Input
              type="number"
              value={form.priceYearly}
              onChange={(e) => setForm((f) => ({ ...f, priceYearly: Number(e.target.value) }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Razorpay plan id — monthly</Label>
            <Input
              value={form.providerPlanIdMonthly}
              placeholder="plan_xxxxxxxx"
              onChange={(e) => setForm((f) => ({ ...f, providerPlanIdMonthly: e.target.value }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Razorpay plan id — yearly</Label>
            <Input
              value={form.providerPlanIdYearly}
              placeholder="plan_xxxxxxxx"
              onChange={(e) => setForm((f) => ({ ...f, providerPlanIdYearly: e.target.value }))}
            />
          </div>
        </div>

        <div className="space-y-1.5">
          <Label className="text-muted-foreground">Description</Label>
          <Input value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} />
        </div>

        <div className="space-y-1.5">
          <Label className="text-muted-foreground">Features (one per line, shown on /pricing)</Label>
          <Textarea
            rows={4}
            value={form.features}
            onChange={(e) => setForm((f) => ({ ...f, features: e.target.value }))}
          />
        </div>

        <div>
          <Label className="text-muted-foreground">Limits (-1 = unlimited)</Label>
          <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {LIMIT_KEYS.map((key) => (
              <div key={key} className="space-y-1">
                <Label className="text-muted-foreground text-xs font-normal">{key}</Label>
                <Input
                  type="number"
                  value={form.limits[key] ?? -1}
                  onChange={(e) =>
                    setForm((f) => ({ ...f, limits: { ...f.limits, [key]: Number(e.target.value) } }))
                  }
                />
              </div>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-6 pt-1">
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={form.isActive} onCheckedChange={(v) => setForm((f) => ({ ...f, isActive: v }))} />
            Active (purchasable / keeps existing subscribers working)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={form.isPublic} onCheckedChange={(v) => setForm((f) => ({ ...f, isPublic: v }))} />
            Public (shown on /pricing)
          </label>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={form.isPopular} onCheckedChange={(v) => setForm((f) => ({ ...f, isPopular: v }))} />
            &quot;Most popular&quot; badge
          </label>
          <div className="flex items-center gap-2 text-sm">
            <Label className="text-muted-foreground">Trial days</Label>
            <Input
              type="number"
              min={0}
              className="w-20"
              value={form.trialDays}
              onChange={(e) => setForm((f) => ({ ...f, trialDays: Number(e.target.value) }))}
            />
          </div>
          <div className="flex items-center gap-2 text-sm">
            <Label className="text-muted-foreground">Sort order</Label>
            <Input
              type="number"
              className="w-20"
              value={form.sortOrder}
              onChange={(e) => setForm((f) => ({ ...f, sortOrder: Number(e.target.value) }))}
            />
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
