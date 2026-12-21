import { Client, Receiver } from '@upstash/qstash';
import { env, getPublicBaseUrl } from '../../config/env.js';

export interface DispatchJob {
  orderId: string;
  attempt: number;
  excludedRiderIds: string[];
}

export interface OfferTimeoutJob {
  offerId: string;
  orderId: string;
  riderId: string;
  attempt: number;
  excludedRiderIds: string[];
}

const qstashClient = env.QSTASH_TOKEN ? new Client({ token: env.QSTASH_TOKEN }) : null;

export const qstashReceiver =
  env.QSTASH_CURRENT_SIGNING_KEY && env.QSTASH_NEXT_SIGNING_KEY
    ? new Receiver({
        currentSigningKey: env.QSTASH_CURRENT_SIGNING_KEY,
        nextSigningKey: env.QSTASH_NEXT_SIGNING_KEY,
      })
    : null;

/**
 * In-process async handlers registered at boot for local dev / tests
 * (used only when QSTASH_TOKEN is not configured).
 */
let localDispatchHandler: ((job: DispatchJob) => Promise<void>) | null = null;
let localTimeoutHandler: ((job: OfferTimeoutJob) => Promise<void>) | null = null;

export function registerLocalHandlers(
  onDispatch: (job: DispatchJob) => Promise<void>,
  onTimeout: (job: OfferTimeoutJob) => Promise<void>,
) {
  localDispatchHandler = onDispatch;
  localTimeoutHandler = onTimeout;
}

/**
 * Publish a dispatch job asynchronously — NEVER runs inside the caller's HTTP request.
 * Production (Vercel): publishes to Upstash QStash -> POST /api/internal/dispatch.
 * Local dev / tests: schedules on next event-loop tick via setImmediate.
 */
export async function enqueueDispatch(job: DispatchJob, requestHost?: string): Promise<void> {
  if (qstashClient) {
    const url = `${getPublicBaseUrl(requestHost)}/api/internal/dispatch`;
    await qstashClient.publishJSON({ url, body: job, retries: 2 });
    return;
  }

  // Local fallback: truly async outside the HTTP response lifecycle
  setImmediate(() => {
    localDispatchHandler?.(job).catch((err) => {
      console.error('[dispatch-local] error:', err);
    });
  });
}

/**
 * Schedule an offer timeout callback after OFFER_TIMEOUT_SEC (default 30s).
 */
export async function enqueueOfferTimeout(
  job: OfferTimeoutJob,
  delaySec = env.OFFER_TIMEOUT_SEC,
  requestHost?: string,
): Promise<void> {
  if (qstashClient) {
    const url = `${getPublicBaseUrl(requestHost)}/api/internal/offer-timeout`;
    await qstashClient.publishJSON({ url, body: job, delay: delaySec, retries: 2 });
    return;
  }

  const timer = setTimeout(() => {
    localTimeoutHandler?.(job).catch((err) => {
      console.error('[timeout-local] error:', err);
    });
  }, delaySec * 1000);
  timer.unref?.();
}
