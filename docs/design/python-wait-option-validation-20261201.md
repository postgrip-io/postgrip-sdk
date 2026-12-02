# Validate Python poll intervals and wait timeouts

Implements SDK issue #197. Status: implemented in Python. TypeScript was
fixed by [poll interval validation](typescript-poll-interval-validation-20261201.md)
(#183) and [wait timeout validation](typescript-timeout-validation-20261201.md)
(#198); Go needs no change. Local tests are the evidence; no live run.

## Problem and scope

Python passed every `poll_interval` (seconds) straight to `asyncio.sleep` or
`time.sleep` and compared every wait `timeout` (seconds) without checking it:

- `Agent(poll_interval=...)` (default 1), the managed Agent's wait after an
  empty or failed poll;
- `WorkflowHandle.result` and `result_sync` (default 1),
  `WorkflowUpdateHandle.result` (default 0.05), and the three `watch_events`
  methods (default 1);
- `SandboxClient.wait_until_running` (default 1);
- the `timeout` of `WorkflowHandle.result`, `result_sync`, `query` and
  `execute_update`, `WorkflowUpdateHandle.result`, `Client.execute_workflow`
  and `WorkflowClient.execute`, where `None` (the default) waits until the
  task finishes, and of `wait_until_running` (default 120).

On `main`, against a recording connection over 300 ms, `WorkflowHandle.result`
with `poll_interval` 0 or -1 called `get_task` 1240 and 1527 times. NaN and
infinity made the first `asyncio.sleep` wait forever. `time.sleep` raises
`ValueError` for a negative value, but only after the first request. A NaN
`poll_interval` reached the Agent's `int(poll_interval)` and raised there.
With a 10 ms poll interval, a NaN or infinite `timeout` kept `result` polling
past 300 ms, and `wait_until_running` never returned, because
`time.monotonic() >= nan` is never true. A zero or negative `timeout` gave up
after one read.

## Invariant and chosen behavior

Every Python poll wait is a positive, finite number of seconds within the
shared limit, and every wait deadline is too, or absent when `timeout` is
`None` and the wait allows that.

- `_wait_options.py` owns the pure policy. `resolve_poll_interval` and
  `resolve_wait_timeout` accept a real number (not `bool`) greater than 0 and
  at most `MAX_WAIT_SECONDS`, 2_147_483.647 seconds. Anything else raises
  `ValueError`, as `history_limits` does. The result is a `float`.
- The range is TypeScript's in seconds: `resolvePollIntervalMs` and
  `resolveWaitTimeoutMs` accept `(0, 2_147_483_647]` ms, so a value means the
  same wait in both SDKs. Python's sleeps have no 32-bit timer limit; the
  shared bound keeps one accepted range across languages and still allows
  waits of 24.8 days.
- `None` keeps its meaning: an unbounded result wait for `timeout`, and the
  120-second default for `wait_until_running`, matching TypeScript's
  omitted-option fallbacks. `None` for `poll_interval` was never valid
  (`asyncio.sleep(None)` raises `TypeError`) and now raises `ValueError`.
- Validation runs before the first request. `Agent.create` raises from the
  constructor before its health request. `execute_workflow` and
  `WorkflowClient.execute` raise before they start a workflow they could not
  wait for, and `query` and `execute_update` before they send their task.
  `WorkflowHandle.watch_events` raises on its first `__anext__` before it
  resolves the task ID, and the other waits before their first read.
- Out-of-range values are rejected, not clamped or reinterpreted, for the
  reasons the TypeScript designs give: a zero, negative or NaN value is a
  caller mistake, and silently mapping it would hide that.

## Other languages

Go uses `time.Duration`, which cannot be NaN or infinite. Its poll intervals
and `SandboxWaitOptions.Timeout` treat zero or negative as the default, and
`WorkflowHandle.Result` is bounded by `context.Context`. Go cannot tell an
unset field from zero; Python can, so it rejects an explicit zero, as
TypeScript does.

## Changes

| Area | Change |
| --- | --- |
| Python model (`_wait_options.py`) | `resolve_poll_interval`, `resolve_wait_timeout`, `MAX_WAIT_SECONDS`. |
| Python runtime (`agent.py`) | `Agent` validates `poll_interval` first. |
| Python client (`client.py`) | Every result wait, `watch_events`, `execute_workflow`, `execute`, `query` and `execute_update` validate first. |
| Python sandbox client (`sandbox.py`) | `wait_until_running` validates both options first. |
| Go, TypeScript | None. |

No OpenAPI contract, generated file, wire type or public export changes.

## Compatibility

A `poll_interval` or `timeout` of 0, a negative, NaN or infinite value, a
non-number or a value above 2_147_483.647 now raises `ValueError`. Such a
`poll_interval` polled in a tight loop, hung, or raised after the first
request. Such a `timeout` never expired or gave up after one read; it now
raises without reading. `None` and valid values behave as before.

## Tests

`python/test/agent/test_wait_options.py` covers the policy and every public
entry point with a recording `urlopen`: each invalid value raises `ValueError`
and no request is sent, including the Agent's health check, and valid values
still end each wait with its own timeout error. Against `main` the Agent test
fails for every invalid value, and the poll interval and timeout tests hang
(stopped by a 20 to 30 second `timeout`). `test_module_boundaries.py` keeps
the policy free of transport and orchestration imports. Existing tests that
passed `poll_interval=0` to finish quickly now pass 0.001.

## Evidence limits

Local recorded-transport tests only; no stage or production run.
`Agent.shutdown(timeout=...)` bounds a drain rather than a poll wait and is
outside this issue. The Agent sent `max(1, int(poll_interval))` as the long
poll's `wait_seconds`, which exceeded the contract maximum of 30 for a
`poll_interval` above 30 seconds; that predated this change and is fixed by
[the Python long-poll wait design](python-long-poll-wait-20261202.md) (#207).
