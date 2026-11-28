import { afterEach, describe, expect, it, vi } from 'vitest';

// requirePlatformAdmin is the server-side authorization gate for
// /admin/billing and every /api/admin/billing/* route. The scenario
// this guards against directly (Phase 17's security audit item
// "normal user cannot access admin billing"): a signed-in company
// user — including an account owner — must be refused unless they
// have their own row in `platform_admins`.

interface BuilderCall {
  table: string;
  eqArgs: [string, unknown][];
}

function makeClient(opts: {
  user: { id: string } | null;
  userErr?: unknown;
  platformAdminRow: { user_id: string } | null;
  lookupError?: unknown;
}) {
  const calls: BuilderCall[] = [];
  const from = (table: string) => {
    const call: BuilderCall = { table, eqArgs: [] };
    calls.push(call);
    const builder = {
      select() {
        return builder;
      },
      eq(col: string, val: unknown) {
        call.eqArgs.push([col, val]);
        return builder;
      },
      maybeSingle() {
        return Promise.resolve({
          data: opts.platformAdminRow,
          error: opts.lookupError ?? null,
        });
      },
    };
    return builder;
  };

  return {
    calls,
    client: {
      auth: {
        getUser: () =>
          Promise.resolve({ data: { user: opts.user }, error: opts.userErr ?? null }),
      },
      from,
    },
  };
}

const createClient = vi.fn();
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => createClient(),
}));

const { requirePlatformAdmin } = await import('./admin');
const { UnauthorizedError, ForbiddenError } = await import('@/lib/auth/account');

afterEach(() => {
  vi.clearAllMocks();
});

describe('requirePlatformAdmin', () => {
  it('resolves for a user with a platform_admins row', async () => {
    const { client, calls } = makeClient({
      user: { id: 'user-1' },
      platformAdminRow: { user_id: 'user-1' },
    });
    createClient.mockReturnValue(client);

    const ctx = await requirePlatformAdmin();
    expect(ctx).toEqual({ userId: 'user-1' });
    // Queries platform_admins by user_id — never trusts a client-
    // supplied id.
    expect(calls[0].table).toBe('platform_admins');
    expect(calls[0].eqArgs).toEqual([['user_id', 'user-1']]);
  });

  it('throws UnauthorizedError with no session', async () => {
    const { client } = makeClient({ user: null, platformAdminRow: null });
    createClient.mockReturnValue(client);
    await expect(requirePlatformAdmin()).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('throws ForbiddenError for a signed-in user with NO platform_admins row (e.g. an ordinary account owner)', async () => {
    const { client } = makeClient({
      user: { id: 'regular-owner' },
      platformAdminRow: null,
    });
    createClient.mockReturnValue(client);
    await expect(requirePlatformAdmin()).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('throws ForbiddenError (not a raw crash) when the lookup itself errors', async () => {
    const { client } = makeClient({
      user: { id: 'user-1' },
      platformAdminRow: null,
      lookupError: { message: 'connection reset' },
    });
    createClient.mockReturnValue(client);
    await expect(requirePlatformAdmin()).rejects.toBeInstanceOf(ForbiddenError);
  });
});
