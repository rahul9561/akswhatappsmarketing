// ============================================================
// PaymentProvider — the abstraction boundary between wacrm's billing
// logic and whichever payment gateway is actually wired up.
//
// Every provider-specific detail (Razorpay's REST shapes, auth
// scheme, webhook signature algorithm, …) lives behind this
// interface, in one implementation file per provider. Routes and UI
// code call `getPaymentProvider()` and never import a provider module
// directly, so switching gateways (or supporting a second one) never
// touches React components or route handlers — only
// `provider/index.ts`'s factory and a new `provider/<name>.ts`.
// ============================================================

export interface CreateCustomerInput {
  accountId: string;
  email: string;
  name: string;
  contact?: string;
}

export interface ProviderCustomer {
  id: string;
}

export interface CreateSubscriptionInput {
  customerId: string;
  /** The provider's own plan id (plans.provider_plan_id_monthly /
   *  _yearly) — NOT wacrm's internal plan id. */
  providerPlanId: string;
  /** Opaque key/value pairs the provider echoes back on webhooks.
   *  Always includes account_id so a webhook can resolve tenancy even
   *  if the local subscription row lookup by provider id ever misses. */
  notes?: Record<string, string>;
  /** Unix seconds to defer the FIRST charge to — how a free trial is
   *  implemented (plans.trial_days). Omit for immediate billing. */
  startAt?: number;
};

export interface ProviderSubscription {
  id: string;
  status: string;
  currentPeriodStart: number | null; // unix seconds
  currentPeriodEnd: number | null;
  shortUrl?: string | null;
}

/** A payment as the provider reports it — read back server-to-server
 *  to verify capture before an invoice is issued. */
export interface ProviderPayment {
  id: string;
  /** Provider status, e.g. Razorpay created/authorized/captured/refunded/failed. */
  status: string;
  /** True once the funds were captured (stays true after a refund). */
  captured: boolean;
  /** Minor units (paise). */
  amount: number;
  currency: string;
  amountRefunded: number;
  method: string | null;
  /** Unix seconds. */
  createdAt: number | null;
}

export interface PaymentProvider {
  readonly name: string;

  /**
   * Fetch a payment directly from the provider. Throws on any API or
   * network failure (callers treat that as retryable) — never returns
   * a guess. Optional so a provider without this capability can't be
   * mistaken for one that verified capture.
   */
  getPayment?(providerPaymentId: string): Promise<ProviderPayment>;

  createCustomer(input: CreateCustomerInput): Promise<ProviderCustomer>;
  createSubscription(input: CreateSubscriptionInput): Promise<ProviderSubscription>;
  /** `atCycleEnd: true` lets the current paid period finish before
   *  cancellation takes effect (cancel_at_period_end semantics);
   *  `false` cancels immediately. */
  cancelSubscription(providerSubscriptionId: string, atCycleEnd: boolean): Promise<void>;
  /** Move a live subscription onto a different provider plan
   *  (upgrade/downgrade), effective per the provider's own proration
   *  rules. */
  changeSubscription(
    providerSubscriptionId: string,
    newProviderPlanId: string,
  ): Promise<ProviderSubscription>;
  getSubscription(providerSubscriptionId: string): Promise<ProviderSubscription | null>;
  /**
   * Pause/resume a live subscription — no billing while paused.
   * Optional: only implement if the underlying provider genuinely
   * supports it (Razorpay does — POST …/pause and …/resume). A
   * provider that can't should omit these rather than fake the
   * behavior; callers must check for their presence before offering
   * pause/resume in the UI (see /api/billing/resume for the pattern).
   */
  pauseSubscription?(providerSubscriptionId: string): Promise<void>;
  resumeSubscription?(providerSubscriptionId: string): Promise<ProviderSubscription>;
  /** Verify a webhook's signature against the raw request body. MUST
   *  be checked before any event is trusted — never branch on webhook
   *  payload contents until this returns true. */
  verifyWebhook(rawBody: string, signatureHeader: string | null): boolean;
}
