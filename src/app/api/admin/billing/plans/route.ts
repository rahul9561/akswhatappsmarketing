// GET /api/admin/billing/plans  — full catalog (including inactive)
// POST /api/admin/billing/plans — create a plan
//
// Platform-admin only. This is how plan prices/limits are made
// "configurable from the admin panel rather than hardcoded" (Phase 4)
// — the app never hardcodes a price; it always reads from `plans`.

import { NextResponse } from 'next/server';

import { requirePlatformAdmin, toErrorResponse } from '@/lib/billing/admin';
import { supabaseAdmin } from '@/lib/billing/admin-client';
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit';

export async function GET() {
  try {
    await requirePlatformAdmin();
    const db = supabaseAdmin();

    const { data, error } = await db.from('plans').select('*').order('sort_order', { ascending: true });
    if (error) {
      console.error('[admin/billing/plans] fetch error:', error);
      return NextResponse.json({ error: 'Failed to load plans' }, { status: 500 });
    }
    return NextResponse.json({ plans: data ?? [] });
  } catch (err) {
    return toErrorResponse(err);
  }
}

interface PlanInput {
  slug?: unknown;
  name?: unknown;
  description?: unknown;
  priceMonthly?: unknown;
  priceYearly?: unknown;
  currency?: unknown;
  features?: unknown;
  limits?: unknown;
  providerPlanIdMonthly?: unknown;
  providerPlanIdYearly?: unknown;
  isActive?: unknown;
  isPublic?: unknown;
  isPopular?: unknown;
  trialDays?: unknown;
  sortOrder?: unknown;
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin();

    const limit = checkRateLimit(`billing:planCreate:${admin.userId}`, RATE_LIMITS.adminAction);
    if (!limit.success) return rateLimitResponse(limit);

    const body = (await request.json().catch(() => null)) as PlanInput | null;
    const slug = str(body?.slug);
    const name = str(body?.name);
    if (!slug || !name) {
      return NextResponse.json({ error: "'slug' and 'name' are required" }, { status: 400 });
    }

    const db = supabaseAdmin();
    const { data, error } = await db
      .from('plans')
      .insert({
        slug,
        name,
        description: str(body?.description),
        price_monthly: num(body?.priceMonthly),
        price_yearly: num(body?.priceYearly),
        currency: str(body?.currency) ?? 'INR',
        features: Array.isArray(body?.features) ? body?.features : [],
        limits: typeof body?.limits === 'object' && body?.limits ? body.limits : {},
        provider_plan_id_monthly: str(body?.providerPlanIdMonthly),
        provider_plan_id_yearly: str(body?.providerPlanIdYearly),
        is_active: body?.isActive !== false,
        is_public: body?.isPublic !== false,
        is_popular: body?.isPopular === true,
        trial_days: num(body?.trialDays, 0),
        sort_order: num(body?.sortOrder, 0),
      })
      .select('*')
      .single();

    if (error || !data) {
      console.error('[admin/billing/plans] insert error:', error);
      const isDup = error?.code === '23505';
      return NextResponse.json(
        { error: isDup ? 'A plan with this slug already exists' : 'Failed to create plan' },
        { status: isDup ? 409 : 500 },
      );
    }

    return NextResponse.json({ plan: data }, { status: 201 });
  } catch (err) {
    return toErrorResponse(err);
  }
}
