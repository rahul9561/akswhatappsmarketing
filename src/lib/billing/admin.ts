// ============================================================
// Platform-admin guard — the SaaS *operator's* auth, not a company's.
//
// Mirrors src/lib/auth/account.ts's requireRole() in shape and error
// handling so /api/admin/billing/* routes read exactly like every
// other route in the app. Backed by the `platform_admins` table
// (migration 040) rather than a column on `profiles`, because RLS
// can't restrict column-level writes — see that migration's header
// comment for the full reasoning.
// ============================================================

import { createClient } from '@/lib/supabase/server';
import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
} from '@/lib/auth/account';

export { toErrorResponse };

export interface PlatformAdminContext {
  userId: string;
}

/**
 * Throws `UnauthorizedError` if there's no session, `ForbiddenError`
 * if the signed-in user is not a platform admin. Uses the RLS-scoped
 * SSR client (not the service-role admin client) for the membership
 * check itself — `platform_admins_select` only lets a user read their
 * own row, which is exactly the check we need and keeps this path
 * off the service-role client entirely.
 */
export async function requirePlatformAdmin(): Promise<PlatformAdminContext> {
  const supabase = await createClient();

  const {
    data: { user },
    error: userErr,
  } = await supabase.auth.getUser();
  if (userErr || !user) {
    throw new UnauthorizedError();
  }

  const { data, error } = await supabase
    .from('platform_admins')
    .select('user_id')
    .eq('user_id', user.id)
    .maybeSingle();

  if (error) {
    console.error('[requirePlatformAdmin] lookup error:', error);
    throw new ForbiddenError('Could not verify platform admin access');
  }
  if (!data) {
    throw new ForbiddenError('Platform admin access required');
  }

  return { userId: user.id };
}
