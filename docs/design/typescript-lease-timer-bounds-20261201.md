# Bound TypeScript lease timers

Implements SDK issue #160. Status: implemented in TypeScript; Go and Python
were checked and need no change.

## Problem and scope

The TypeScript managed `Agent` derives two timers from a task's server-supplied
`lease_timeout_seconds` (contract: integer, minimum 0, no maximum):

- the lease renewal loop waits `max(100, floor(lease * 1000 / 3))` ms between
  heartbeats;
- an activity's start-to-close deadline, which the SDK encodes as the lease,
  arms `setTimeout(lease * 1000)`.

`setTimeout` holds a signed 32-bit delay. Node and browsers run a larger delay
after 1 ms (Node prints `TimeoutOverflowWarning`). A lease above 6,442,451 s
(about 74.6 days) therefore turned the renewal loop into a heartbeat request
every millisecond, and any activity lease above 2,147,483 s (about 24.8 days,
for example `startToCloseTimeoutMs` of 30 days) failed with `TimeoutFailure`
after 1 ms. The same applied to non-finite values reaching `withTimeout`.

Go uses `time.Ticker` with a 64-bit duration and a 500 ms floor; Python uses
`asyncio` timeouts with a 0.5 s floor. Neither overflows, so this slice is
TypeScript only. It does not change the wire contract, the server's lease
policy, the Agent's poll interval option, or whether an activity deadline is
hard (TypeScript and Python fail an activity past its lease; Go does not).

## Invariant

Every timer the Agent arms from a lease uses a finite delay within
`[0, 2^31 - 1]` ms, and a renewal interval is always shorter than the positive
whole-second lease it renews.

## Behavior

- `_lease.ts` owns the pure policy. `leaseRenewalIntervalMs` returns a third of
  the lease clamped to `[500, 2^31 - 1]` ms. A missing, zero, negative or
  non-finite lease uses the existing 30-second default. The 500 ms floor
  matches Go and Python; it changes only one-second leases (333 ms to 500 ms),
  which still renew twice per lease.
- `activityTimeoutMs` returns the start-to-close deadline only for a positive,
  finite lease whose millisecond value is finite; otherwise there is no
  deadline, as before for a zero lease.
- `setBoundedTimeout` arms a delay in steps of at most `2^31 - 1` ms, so a long
  activity deadline fires at its real time. `withTimeout` uses it and treats a
  non-finite timeout as no deadline.
- The renewal interval is clamped rather than chunked: a renewal every 24.8
  days keeps any lease longer than 74 days alive.

The Agent runtime orchestration consumes the policy; no generated binding,
transport, public export or wire type changes.

## Validation

`typescript/test/agent/lease-renewal.test.ts` drives real Agent dispatch with
recorded connections. Before the fix, a workflow task with a 7,000,000 s lease
sent 54 heartbeats in 60 ms, an activity with a 2,592,000 s lease failed with
`activity work timed out` after 1 ms, and a 9,000,000 s lease armed timers
beyond the limit. Unit tests cover the interval floor, ceiling and defaults,
activity deadline derivation and bounded re-arming and cancellation with fake
timers. Run the TypeScript typecheck, build and full test suite plus the
package-layout check.

## Evidence limits

Local recorded-connection tests only; no stage or production run. Server-side
lease caps, if any, are not asserted here.
