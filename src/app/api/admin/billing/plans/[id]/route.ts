// PUT/DELETE /api/admin/billing/plans/[id] — edit or retire a plan.
// Platform-admin only. DELETE actually deactivates (is_active=false)
// rather than removing the row — existing subscriptions FK to
// plans.id, and a hard delete would either cascade-fail or orphan
// active subscribers' billing history.

import { NextResponse } from 'next/server';

import { requirePlatformAdmin, toErrorResponse } from '@/lib/billing/admin';
import { supabaseAdmin } from '@/lib/billing/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

function num(v: unknown): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}
function str(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') return null;
  return v.trim() || null;
}

export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin();
    const { id } = await params;

    const limit = checkRateLimit(`billing:planUpdate:${admin.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });

    const patch: Record<string, unknown> = {};
    if (body.name !== undefined) patch.name = str(body.name);
    if (body.description !== undefined) patch.description = str(body.description);
    if (body.priceMonthly !== undefined) patch.price_monthly = num(body.priceMonthly);
    if (body.priceYearly !== undefined) patch.price_yearly = num(body.priceYearly);
    if (body.currency !== undefined) patch.currency = str(body.currency);
    if (body.features !== undefined && Array.isArray(body.features)) patch.features = body.features;
    if (body.limits !== undefined && typeof body.limits === 'object' && body.limits) patch.limits = body.limits;
    if (body.providerPlanIdMonthly !== undefined) patch.provider_plan_id_monthly = str(body.providerPlanIdMonthly);
    if (body.providerPlanIdYearly !== undefined) patch.provider_plan_id_yearly = str(body.providerPlanIdYearly);
    if (body.isActive !== undefined) patch.is_active = body.isActive === true;
    if (body.isPublic !== undefined) patch.is_public = body.isPublic === true;
    if (body.isPopular !== undefined) patch.is_popular = body.isPopular === true;
    if (body.trialDays !== undefined) patch.trial_days = num(body.trialDays) ?? 0;
    if (body.sortOrder !== undefined) patch.sort_order = num(body.sortOrder) ?? 0;

    const db = supabaseAdmin();
    const { data, error } = await db.from('plans').update(patch).eq('id', id).select('*').maybeSingle();

    if (error) {
      console.error('[admin/billing/plans/:id] update error:', error);
      return NextResponse.json({ error: 'Failed to update plan' }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({ error: 'Plan not found' }, { status: 404 });
    }

    return NextResponse.json({ plan: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const admin = await requirePlatformAdmin();
    const { id } = await params;

    const limit = checkRateLimit(`billing:planDeactivate:${admin.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const db = supabaseAdmin();
    const { error } = await db.from('plans').update({ is_active: false, is_public: false }).eq('id', id);

    if (error) {
      console.error('[admin/billing/plans/:id] deactivate error:', error);
      return NextResponse.json({ error: 'Failed to deactivate plan' }, { status: 500 });
    }

    return NextResponse.json({ status: 'ok' });
  } catch (err) {
    return toErrorResponse(err);
  }
}
