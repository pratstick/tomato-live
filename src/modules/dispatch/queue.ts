import { Client, Receiver } from '@upstash/qstash';
import { waitUntil } from '@vercel/functions';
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
 * Async handlers registered at boot (used when QSTASH_TOKEN is not configured).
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
 * Publish a dispatch job asynchronously — NEVER runs inline in the HTTP response path.
 * 1. If QSTASH_TOKEN is configured: publishes to Upstash QStash -> POST /api/internal/dispatch.
 * 2. On Vercel without QStash: uses Vercel's waitUntil() so the invocation stays alive after
 *    responding until dispatch finishes (never prematurely frozen!).
 * 3. Local dev / tests: schedules on next event-loop tick via setImmediate.
 */
export async function enqueueDispatch(job: DispatchJob, requestHost?: string): Promise<void> {
  if (qstashClient) {
    const url = `${getPublicBaseUrl(requestHost)}/api/internal/dispatch`;
    await qstashClient.publishJSON({ url, body: job, retries: 2 });
    return;
  }

  if (process.env.VERCEL && localDispatchHandler) {
    waitUntil(
      localDispatchHandler(job).catch((err) => {
        console.error('[dispatch-waitUntil] error:', err);
      }),
    );
    return;
  }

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

  const runAfterDelay = () =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (!localTimeoutHandler) return resolve();
        localTimeoutHandler(job)
          .catch((err) => console.error('[timeout-local] error:', err))
          .finally(resolve);
      }, delaySec * 1000);
      timer.unref?.();
    });

  if (process.env.VERCEL) {
    waitUntil(runAfterDelay());
    return;
  }

  void runAfterDelay();
}
