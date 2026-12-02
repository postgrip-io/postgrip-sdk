# Keep the Python Agent long-poll wait within the contract

Implements SDK issue #207. Status: implemented in Python; Go and TypeScript
need no change. Local tests are the evidence; no live run. Follows
[Python wait option validation](python-wait-option-validation-20261201.md),
which recorded this gap as a limit.

## Problem and scope

The managed Python Agent long-polls `pollAgentTask` with
`wait_seconds=max(1, int(self.poll_interval))`. The Agent contract
(`contracts/agent-openapi.json`) bounds that query parameter to
`minimum: 0, maximum: 30` (default 20). #197 accepts any `poll_interval` up to
2_147_483.647 seconds, so `Agent(poll_interval=45)` sent `wait_seconds=45`, and
the largest accepted value sent `2147483`. On `main` the new regression test
observed exactly those values for poll intervals of 45, 3600 and
`MAX_WAIT_SECONDS`.

The other SDKs already stay in range. The Go worker's `PollTask` omits
`wait_seconds`, so the server holds for the contract default of 20. The
TypeScript Agent sends a fixed `waitSeconds: 20`. Both keep their poll interval
only as the wait after an empty or failed poll.

The low-level `Connection.poll_task_response(wait_seconds=...)` methods in each
SDK pass a caller's explicit value through unchanged, as every generated
operation passes its parameters. This issue covers the value the SDK itself
chooses; it does not add client-side schema validation to generated
operations.

## Invariant and chosen behavior

Every `wait_seconds` the managed Python Agent sends is an integer in
`[1, 30]`, within the contract's `[0, 30]`.

- `_wait_options.long_poll_wait_seconds(poll_interval)` owns the pure rule:
  `min(MAX_POLL_WAIT_SECONDS, max(MIN_POLL_WAIT_SECONDS, int(poll_interval)))`,
  with `MIN_POLL_WAIT_SECONDS = 1` and `MAX_POLL_WAIT_SECONDS = 30`. The Agent's
  poll loop calls it in place of the inline expression.
- A poll interval of 1 to 30 seconds sends exactly what it did before. Only a
  poll interval above 30 changes: the server holds an idle poll for 30 seconds,
  and the Agent then still sleeps its full `poll_interval` before polling again,
  as it already did after every empty poll.
- The lower bound of 1 is kept from the previous expression. The contract
  allows 0, but an immediate answer would make the idle loop send one request
  per `poll_interval`.
- Python keeps deriving the hold from `poll_interval` rather than adopting
  TypeScript's fixed 20. `Agent.shutdown` only sets a flag that the loop checks
  between polls, and the poll runs in a worker thread that cannot be cancelled,
  so a fixed 20-second hold would make shutdown with the default
  `poll_interval=1` wait up to 20 seconds. Changing that needs cancellable
  polls and is out of scope.

## Changes

| Area | Change |
| --- | --- |
| Python model (`_wait_options.py`) | `MIN_POLL_WAIT_SECONDS`, `MAX_POLL_WAIT_SECONDS`, `long_poll_wait_seconds`. |
| Python Agent (`agent.py`) | The poll loop sends `long_poll_wait_seconds(self.poll_interval)`. |
| Tests (`test_wait_options.py`) | The sent `wait_seconds` for poll intervals from 0.001 to `MAX_WAIT_SECONDS`, and a check that the bounds match the contract's `pollAgentTask` schema, so a contract change fails the test. |
| Docs | [Configuration](../configuration.md) states the Python Agent's long-poll wait; Python release notes; the #197 design's limit links here. |

No generated file, contract mirror, public export or wire type changes. The
long-poll timeout headroom in `_connection.py` (`wait_seconds` plus 30
seconds) is unchanged and now never exceeds 60 seconds for the Agent's polls.

## Evidence limits

Local tests with a replaced `poll_task_response`; no stage or production run.
How the server answers an out-of-range `wait_seconds` (rejection or clamping)
was not checked and no longer matters for the Agent's own polls.
