import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { razorpayProvider } from './razorpay';

const SECRET = 'test-razorpay-webhook-secret';
const ORIGINAL_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;

function sign(body: string, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

describe('razorpayProvider.verifyWebhook', () => {
  beforeEach(() => {
    process.env.RAZORPAY_WEBHOOK_SECRET = SECRET;
  });
  afterEach(() => {
    process.env.RAZORPAY_WEBHOOK_SECRET = ORIGINAL_SECRET;
  });

  const body = JSON.stringify({ event: 'subscription.activated', payload: {} });

  it('accepts a correctly signed payload', () => {
    const signature = sign(body, SECRET);
    expect(razorpayProvider.verifyWebhook(body, signature)).toBe(true);
  });

  it('rejects a payload signed with the wrong secret', () => {
    const signature = sign(body, 'a-completely-different-secret');
    expect(razorpayProvider.verifyWebhook(body, signature)).toBe(false);
  });

  it('rejects a tampered body even with a signature that was valid for the original', () => {
    const signature = sign(body, SECRET);
    const tampered = body.replace('subscription.activated', 'subscription.cancelled');
    expect(razorpayProvider.verifyWebhook(tampered, signature)).toBe(false);
  });

  it('rejects a missing signature header', () => {
    expect(razorpayProvider.verifyWebhook(body, null)).toBe(false);
  });

  it('is case-insensitive on the hex signature (Razorpay sends lowercase; defensive either way)', () => {
    const signature = sign(body, SECRET).toUpperCase();
    expect(razorpayProvider.verifyWebhook(body, signature)).toBe(true);
  });

  it('fails closed when RAZORPAY_WEBHOOK_SECRET is not configured', () => {
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    const signature = sign(body, SECRET);
    expect(razorpayProvider.verifyWebhook(body, signature)).toBe(false);
  });
});
