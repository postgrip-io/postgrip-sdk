/**
 * Lease timing for the managed Agent runtime: pure interval and timeout
 * policy, plus a timer that honors delays beyond the platform limit. The Agent
 * owns the renewal loop and deadlines that consume them.
 */

/** Largest delay `setTimeout` honors; Node and browsers run larger delays after 1 ms. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Lease assumed when a task carries no usable lease timeout. */
const DEFAULT_LEASE_TIMEOUT_SECONDS = 30;

/** Shortest renewal interval, matching the Go and Python runtimes. */
const MIN_RENEWAL_INTERVAL_MS = 500;

/**
 * Returns how often to renew a task lease: a third of the lease, at least
 * 500 ms and never beyond the platform timer limit. A missing, zero, negative
 * or non-finite lease uses the 30-second default.
 */
export function leaseRenewalIntervalMs(leaseTimeoutSeconds: number | undefined): number {
  const lease = isPositiveFinite(leaseTimeoutSeconds) ? leaseTimeoutSeconds : DEFAULT_LEASE_TIMEOUT_SECONDS;
  const interval = Math.floor((lease * 1000) / 3);
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(MIN_RENEWAL_INTERVAL_MS, interval));
}

/**
 * Returns an activity's start-to-close timeout in milliseconds, or undefined
 * when the task carries no positive, finite lease timeout. The value may
 * exceed the platform timer limit; arm it with {@link setBoundedTimeout}.
 */
export function activityTimeoutMs(leaseTimeoutSeconds: number | undefined): number | undefined {
  if (!isPositiveFinite(leaseTimeoutSeconds)) return undefined;
  const timeoutMs = leaseTimeoutSeconds * 1000;
  return Number.isFinite(timeoutMs) ? timeoutMs : undefined;
}

/**
 * Runs `callback` once after `delayMs`, re-arming in steps no longer than
 * {@link MAX_TIMER_DELAY_MS} so a long delay never collapses to 1 ms. A
 * negative delay runs on the next timer turn. Returns a function that cancels
 * the pending callback.
 */
export function setBoundedTimeout(callback: () => void, delayMs: number): () => void {
  if (Number.isNaN(delayMs)) {
    throw new RangeError('postgrip-agent: timer delay must be a number');
  }
  let remaining = Math.max(0, delayMs);
  let handle: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    const step = Math.min(remaining, MAX_TIMER_DELAY_MS);
    remaining -= step;
    handle = setTimeout(() => {
      if (remaining > 0) {
        arm();
        return;
      }
      callback();
    }, step);
  };
  arm();
  return () => clearTimeout(handle);
}

function isPositiveFinite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
