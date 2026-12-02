# Validate TypeScript wait timeouts

Implements SDK issue #198. Status: implemented in TypeScript. Go needs no
change. Python's matching gap, recorded below, is fixed by issue #197.
Local tests are the evidence; no live run.

## Problem and scope

[Poll interval validation](typescript-poll-interval-validation-20261201.md)
(#183) checked `pollIntervalMs` only. The `timeoutMs` beside it went unchecked
at every wait that accepts one:

- `WorkflowClient.execute`, `WorkflowHandle.result` and
  `WorkflowUpdateHandle.result`, where an omitted timeout waits until the task
  finishes;
- `SandboxWaitOptions.timeoutMs` for `SandboxClient.waitUntilRunning`, which
  defaults to 120_000 ms.

The result waits compare `Date.now() - started > timeoutMs` after each read.
NaN is never exceeded, so a NaN timeout waits forever, as do Infinity and
values beyond any practical wait. A zero or negative timeout has already
passed, so the wait gives up after its first read.

The sandbox wait computes `deadline = Date.now() + timeoutMs` and bounds each
request with `AbortSignal.timeout(remaining)`. A NaN deadline is never
reached, a zero or negative one aborts the first request after 1 ms, Infinity
makes `AbortSignal.timeout` throw its own range error, and Node runs a delay
above 2^31 - 1 ms after about 1 ms. On `main`, with a recording connection and
a 10 ms poll interval, a NaN, Infinity or 2^31 `timeoutMs` kept
`WorkflowHandle.result` polling past 300 ms (30 reads), and a NaN, zero or
negative `timeoutMs` made `waitUntilRunning` reject with the aborted request's
`TimeoutError` instead of the wait's own error.

## Invariant and chosen behavior

Every wait the TypeScript SDK bounds by a caller's `timeoutMs` has a positive,
finite deadline within the platform timer limit, or no deadline when the
option is omitted and the wait allows that.

- `_wait_timeout.ts` owns the pure policy. `resolveWaitTimeoutMs` returns the
  call site's fallback when the option is `undefined` or `null`: no fallback
  (no deadline) for the result waits, 120_000 ms for `waitUntilRunning`.
  Otherwise the value must be a number greater than 0 and at most
  `MAX_TIMER_DELAY_MS` (2_147_483_647, from `_lease.ts`). Anything else throws
  a `TypeError`, as `pollIntervalMs` and `historyLimits` do. Fractional
  milliseconds stay valid.
- The range matches `resolvePollIntervalMs` and the transport's per-request
  `timeoutMs`, so every TypeScript millisecond option accepts the same values.
  The sandbox wait arms a timer from what remains of the timeout, so the upper
  bound is a real limit there. The result waits use no timer for the timeout,
  but share the range so the same option means the same thing on every wait.
- The value is validated before the first request. `WorkflowClient.execute`
  rejects before it starts a workflow it could not wait for.
  `WorkflowHandle.result` rejects before it resolves the task ID, and
  `WorkflowUpdateHandle.result` and `waitUntilRunning` reject before their
  first read.
- Zero, negative, infinite and NaN values are rejected, not reinterpreted. A
  timeout that has already passed or never passes is a caller mistake, and
  silently mapping it to "no timeout" or a default would hide that. Omit the
  option for an unbounded result wait.

## Other languages

- Go bounds `WorkflowHandle.Result` with its `context.Context`, so it has no
  timeout option. `SandboxWaitOptions.Timeout` is a `time.Duration`, which
  cannot be NaN or infinite and has no 32-bit timer limit; zero or negative
  means the 2-minute default. Go cannot tell an unset field from zero;
  TypeScript can, so it rejects an explicit zero instead of reinterpreting it.
  Positive values in range mean the same wait in both.
- Python's `timeout` (seconds) on `WorkflowHandle.result`, `result_sync`,
  `execute_workflow`, `query`, `execute_update` and
  `SandboxClient.wait_until_running` has the same gaps: NaN and infinity never
  expire and zero or negative values give up after the first read. Issue #197
  validates them with the same accepted range in seconds; see
  [Python wait option validation](python-wait-option-validation-20261201.md).

## Changes

| Area | Change |
| --- | --- |
| TypeScript model (`_wait_timeout.ts`) | `resolveWaitTimeoutMs`. |
| TypeScript client (`client.ts`) | `execute` and both `result` methods validate first. |
| TypeScript sandbox client (`sandbox.ts`) | `waitUntilRunning` validates first. |
| Go, Python | None. |

No OpenAPI contract, generated file, wire type or public export changes.

## Compatibility

A `timeoutMs` of 0, a negative, NaN or infinite value, or one above
2_147_483_647 now throws a `TypeError`. NaN, infinite and over-limit result
timeouts never expired, and the sandbox wait failed with an unrelated aborted
request or range error for every rejected value. A zero or negative result
timeout used to report a `TimeoutFailure` after one read; it now throws a
`TypeError` without reading. Valid values and the defaults behave as before.

## Tests

`typescript/test/agent/wait-timeout.test.ts` covers the policy and every
public entry point with a recording connection: each invalid value rejects
with `TypeError` and no request is sent, and execute starts no workflow. A
valid 1 ms timeout still ends each wait with its own timeout error. Against
`main` both entry-point tests fail: the result waits report a
`TimeoutFailure` or poll until the test times out, and the sandbox wait
rejects with its timeout error after a read. `module-ownership.test.ts` keeps
the policy free of transport and orchestration imports.

## Evidence limits

Local recorded-connection tests only; no stage or production run.
`AgentShutdownOptions.timeoutMs` bounds a drain, not a poll wait; it treats a
negative value as "wait for the drain" and is outside this issue.
