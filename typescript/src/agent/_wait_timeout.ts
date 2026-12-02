/**
 * Wait deadline policy: pure validation of a caller's `timeoutMs` for the
 * client's workflow result waits and the sandbox readiness wait.
 */

import { MAX_TIMER_DELAY_MS } from './_lease.js';

/**
 * Returns the timeout that bounds a wait, or `fallbackMs` when the option is
 * omitted. Without a fallback an omitted timeout stays `undefined`, which the
 * caller reads as "wait until the task finishes".
 *
 * A given timeout must be a positive, finite number of milliseconds no greater
 * than the platform timer limit. NaN never expires, zero and negative values
 * have already passed, and infinite or larger values overflow the timers that
 * bound a request, so they all throw a `TypeError`. Omit the option for an
 * unbounded result wait.
 */
export function resolveWaitTimeoutMs(value: number | undefined, fallbackMs: number): number;
export function resolveWaitTimeoutMs(value: number | undefined, fallbackMs?: number): number | undefined;
export function resolveWaitTimeoutMs(value: number | undefined, fallbackMs?: number): number | undefined {
  if (value == null) return fallbackMs;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
    throw new TypeError(
      `postgrip-agent: timeoutMs must be a positive number of milliseconds no greater than ${MAX_TIMER_DELAY_MS}`,
    );
  }
  return value;
}
