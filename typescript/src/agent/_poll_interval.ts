/**
 * Poll cadence policy: pure validation of a caller's `pollIntervalMs`. The
 * managed Agent's poll loop and the client and sandbox waits consume it.
 */

import { MAX_TIMER_DELAY_MS } from './_lease.js';

/**
 * Returns the poll interval to wait between polls, or `fallbackMs` when the
 * option is omitted.
 *
 * A given interval must be a positive, finite number of milliseconds no
 * greater than the platform timer limit. Zero, negative, NaN, infinite and
 * larger values all make `setTimeout` fire after about 1 ms, which would turn
 * a failed or empty poll into a tight loop, so they throw a `TypeError`.
 */
export function resolvePollIntervalMs(value: number | undefined, fallbackMs: number): number {
  if (value == null) return fallbackMs;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
    throw new TypeError(
      `postgrip-agent: pollIntervalMs must be a positive number of milliseconds no greater than ${MAX_TIMER_DELAY_MS}`,
    );
  }
  return value;
}
