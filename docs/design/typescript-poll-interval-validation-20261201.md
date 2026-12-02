# Validate TypeScript poll intervals

Implements SDK issue #183. Status: implemented in TypeScript. Go needs no
change; Python's related gap, recorded below, is fixed by issue #197.
Local tests are the evidence; no live run.

## Problem and scope

Every TypeScript `pollIntervalMs` option went straight to `setTimeout`:

- `AgentOptions.pollIntervalMs` (default 1000), the managed Agent's wait
  after an empty or failed poll;
- `WorkflowClient.execute` and `WorkflowHandle.result` (default 1000),
  `WorkflowUpdateHandle.result` (default 50);
- `WatchEventsOptions.pollIntervalMs` (default 1000) for the three
  `watchEvents` methods;
- `SandboxWaitOptions.pollIntervalMs` (default 1000) for
  `SandboxClient.waitUntilRunning`.

Node and browsers run a delay that is NaN, negative, infinite or above
2^31 - 1 ms after about 1 ms, and a zero delay does the same. Each of these
turned the loop into a request about every millisecond. On `main`, with a
recording connection over 100 ms, `pollIntervalMs` of -1, NaN, Infinity and
2^31 made the Agent poll 337 to 364 times and `WorkflowHandle.result` call
`getTask` 84 to 91 times, against 4 and 1 at the 1000 ms default.

## Invariant and chosen behavior

Every poll wait the TypeScript SDK arms from a caller's `pollIntervalMs` is a
positive, finite delay within the platform timer limit.

- `_poll_interval.ts` owns the pure policy. `resolvePollIntervalMs` returns
  the call site's default when the option is `undefined` or `null`. Otherwise
  the value must be a number greater than 0 and at most `MAX_TIMER_DELAY_MS`
  (2_147_483_647, from `_lease.ts`). Anything else throws a `TypeError`, as
  `historyLimits` does for its options. Fractional milliseconds stay valid.
- The value is validated before the first request. `Agent.create` rejects
  before its health request. `WorkflowClient.execute` rejects before it
  starts a workflow it could not wait for. `WorkflowHandle.watchEvents`
  rejects before it resolves the task ID, and every other `watchEvents`
  rejects on its first `next()`. `waitUntilRunning` and both `result` methods
  reject before their first read.
- Out-of-range values are rejected, not clamped. A poll interval above 24.8
  days has no use, and clamping would hide a units mistake. The lease timer
  helpers in `_lease.ts` clamp or step server-supplied leases because the
  server, not the caller, picks those.

## Other languages

- Go uses `time.Duration`, which cannot be NaN or infinite and has no 32-bit
  timer limit. `worker.Options.PollInterval` and
  `SandboxWaitOptions.PollInterval` treat zero or negative as the 1 s default,
  so Go has no tight loop. Go cannot tell an unset field from zero; TypeScript
  can, so it rejects an explicit zero instead of reinterpreting it. Positive
  values in range mean the same wait in both.
- Python passes `poll_interval` (seconds) to `asyncio.sleep` and `time.sleep`
  without validation. Zero makes every wait return at once. A negative value
  does the same in the asyncio paths (`Agent.run`, `WorkflowHandle.result`,
  `watch_events`; 24770 `asyncio.sleep(-1)` calls in 50 ms locally), while
  `time.sleep` in `result_sync` and `wait_until_running` raises `ValueError`.
  NaN waits forever in `asyncio.sleep`, and the Agent's `int(poll_interval)`
  raises at the first poll. Issue #197 applies the same range in seconds; see
  [Python wait option validation](python-wait-option-validation-20261201.md).

## Changes

| Area | Change |
| --- | --- |
| TypeScript model (`_poll_interval.ts`) | `resolvePollIntervalMs`. |
| TypeScript runtime (`agent.ts`) | Agent constructor validates `pollIntervalMs`. |
| TypeScript client (`client.ts`) | `execute`, both `result` methods and every `watchEvents` validate first. |
| TypeScript sandbox client (`sandbox.ts`) | `waitUntilRunning` validates first. |
| Go, Python | None. |

No OpenAPI contract, generated file, wire type or public export changes.

## Compatibility

A `pollIntervalMs` of 0, a negative, NaN or infinite value, or one above
2_147_483_647 now throws a `TypeError`. Each of those already polled about
every millisecond, so no working configuration changes. Valid values and the
defaults behave as before.

## Tests

`typescript/test/agent/poll-interval.test.ts` covers the policy and every
public entry point with a recording connection: each invalid value rejects
with `TypeError` and no request (including the Agent's health check) is
sent, while a 20 ms Agent poll interval
keeps the loops to tens of polls over 100 ms. Against `main` the four
entry-point tests fail (the Agent is created, and the waits poll until the
test times out). `module-ownership.test.ts` keeps the policy free of
transport and orchestration imports.

## Evidence limits

Local recorded-connection tests only; no stage or production run.
