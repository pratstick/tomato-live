import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '../src/modules/payments/routes.js';

const SECRET = 'whsec_aiopen_r2_test';

function makeSig(rawBody: string, t: number, secret = SECRET) {
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

describe('Payment webhook HMAC verification (M6)', () => {
  const body = JSON.stringify({
    id: 'evt_test_1',
    type: 'payment.succeeded',
    data: { order_id: '11111111-1111-4111-8111-111111111111', amount: 349 },
  });

  it('accepts a valid freshly signed webhook', () => {
    const now = 1_700_000_000;
    const res = verifyWebhookSignature(body, makeSig(body, now), SECRET, 300, now + 5);
    expect(res.valid).toBe(true);
    expect(res.timestamp).toBe(now);
  });

  it('rejects a forged secret signature', () => {
    const now = 1_700_000_000;
    const res = verifyWebhookSignature(body, makeSig(body, now, 'wrong_secret'), SECRET, 300, now);
    expect(res.valid).toBe(false);
  });

  it('rejects tampered raw body', () => {
    const now = 1_700_000_000;
    const sig = makeSig(body, now);
    const tampered = body.replace('349', '1');
    const res = verifyWebhookSignature(tampered, sig, SECRET, 300, now);
    expect(res.valid).toBe(false);
  });

  it('rejects stale replayed timestamps outside skew window', () => {
    const now = 1_700_000_000;
    const res = verifyWebhookSignature(body, makeSig(body, now - 600), SECRET, 300, now);
    expect(res.valid).toBe(false);
    expect(res.reason).toMatch(/timestamp/i);
  });

  it('rejects missing or malformed X-Signature header', () => {
    expect(verifyWebhookSignature(body, undefined, SECRET, 300).valid).toBe(false);
    expect(verifyWebhookSignature(body, 'invalid', SECRET, 300).valid).toBe(false);
  });
});
