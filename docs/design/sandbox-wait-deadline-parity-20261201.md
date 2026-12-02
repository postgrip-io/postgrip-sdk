# Sandbox wait deadline parity

Implements SDK issue #199. Status: implemented in TypeScript and Python. Go
is the reference and does not change. Local tests are the evidence; no live
run.

## Problem and scope

[The deterministic Go test](sandbox-wait-deadline-test-20261201.md) (#182)
pinned how Go's `SandboxClient.WaitUntilRunning` ends: `Timeout` bounds each
request as well as the gaps between them, and the call returns at the
deadline. The error names the state of the last record read, or `unknown` when
no read completed in time, and wraps the request's deadline error when the
deadline landed during a read. A state the agent has not yet observed carries
`(agent has not observed the latest request)`. A caller's cancellation is
reported as cancellation, and any other request failure is returned as is.

TypeScript and Python did not match:

- TypeScript bounded each read with `AbortSignal.timeout(remaining)`. A
  deadline that landed during a read rejected with the aborted request's own
  `TimeoutError: The operation was aborted due to timeout`, losing the state.
  The sleep between reads was not clamped, so a poll interval longer than the
  time remaining returned about one interval after the deadline.
- Python did not bound its reads at all. On `main`, a read the server never
  answers lasted the connection's socket timeout (10 s in the regression) and
  surfaced as a bare `timed out` error; a slow answer let the wait last until
  it arrived. A sleep that reached the deadline also made one more read before
  raising.
- Neither noted a state the agent had not observed, and neither attached the
  interrupted request's error to the timeout error.

## Invariant

Every language's sandbox wait returns at its configured deadline. When it
expires, the error names the last observed state, or `unknown`, notes a
generation the agent has not observed, and keeps the interrupted request's
error as its cause when the deadline landed during a read. A caller's
cancellation and a request failure before the deadline surface unchanged.

## Chosen behavior

TypeScript, `SandboxClient.waitUntilRunning`:

- Each read gets a signal from `deadlineSignal` in `src/internal/polling.ts`,
  a neutral helper next to `abortableDelay`. It aborts with the caller's
  reason when the caller aborts, or with a `TimeoutError` at the deadline, and
  reports whether the deadline has passed. It uses `setTimeout`, so it honors
  the same fake timers as the rest of the wait. Request cancellation stays out
  of the plane client, as the architecture requires.
- When a read rejects after the deadline and the caller has not aborted, the
  wait throws its timeout error with the read's error as `cause`. Otherwise
  the read's error is rethrown.
- The sleep between reads is `abortableDelay(min(pollIntervalMs, remaining))`
  on the caller's signal, and reaching the deadline during it throws the
  timeout error without another read, as Go's deadline timer does.
- The error stays a plain `Error` with the existing message, so existing
  `instanceof` and message checks keep working.

Python, `SandboxClient.wait_until_running`:

- Each read runs through `RequestDeadline.call` from `_internal/http.py`.
  The read runs on a worker thread whose request cancellation event a
  `threading.Timer` sets at the deadline, and that also reads as set while an
  enclosing cancellation event is. This reuses the existing cancellation
  adapter: once a socket exists, the cancellation-aware connection closes it
  and the executor raises `RequestCancelled`, as when a `run_cancellable`
  caller is cancelled. Name resolution and connection setup have no socket to
  close, so the calling thread stops waiting at the deadline (or on the
  enclosing cancellation) either way and raises `RequestCancelled` itself; the
  worker ends once its request observes the event. Go's dialer honors the
  context deadline in the same phases. No generated binding changes.
- The event's blocking `wait`, which the executor's retry backoff uses,
  observes an enclosing cancellation too, checking it every 10 ms like the
  cancellation watcher.
- When a read fails after the deadline and no enclosing cancellation fired,
  the wait raises its `TimeoutError` from the read's error. Otherwise the
  error propagates.
- After the clamped sleep, reaching the deadline raises without another read.
- The error stays the built-in `TimeoutError` with the existing message.

## Changes

| Area | Change |
| --- | --- |
| TypeScript shared infrastructure (`internal/polling.ts`) | `deadlineSignal`. |
| TypeScript sandbox client (`agent/sandbox.ts`) | Deadline-bounded reads, clamped abortable sleep, timeout error with state, generation note and `cause`. `combineAbortSignals` removed. |
| Python shared infrastructure (`_internal/http.py`) | `RequestDeadline`. |
| Python sandbox client (`agent/sandbox.py`) | Deadline-bounded reads, no read after the deadline, timeout error with state, generation note and cause. |
| Go | None. |

No OpenAPI contract, generated file, wire type or public export changes.

## Compatibility

Valid waits that finish in time behave as before. A wait that expires now
always raises the wait's timeout error, never the aborted request's error,
and returns at the deadline. Python's message no longer reports a
provisioning state that a slow answer delivered after the deadline. The state
in the message may carry the generation note.

## Tests

Both suites mirror Go's table on a fake clock:

| Case | Transport | Error state | Cause | Reads |
| --- | --- | --- | --- | --- |
| deadline between polls | every read answers `provisioning` | `provisioning` | none | more than one |
| deadline during a later poll | read 1 answers, read 2 delays past the deadline | `provisioning` | the request's deadline error | 2 |
| deadline before the first observation | read 1 delays past the deadline | `unknown` | the request's deadline error | 1 |

Each also asserts that fake elapsed time equals the timeout and the full
message. Further cases cover the generation note, a poll interval longer than
the timeout (one read, return at the deadline), a caller or enclosing
cancellation mid-read (surfaced as cancellation), and a transport failure
before the deadline (raised as is).

- `typescript/test/agent/sandbox-wait-deadline.test.ts` uses Vitest fake
  timers, which drive `Date.now`, the deadline signal, the sleep and the
  transport's request timer. Its fake `fetch` answers at once or waits until
  the request signal aborts. Against `main`, the two mid-read cases get
  `The operation was aborted due to timeout`, the generation case lacks the
  note, and the long-interval case times out the test.
- `python/test/agent/test_sandbox_wait_deadline.py` patches the wait's
  `time.monotonic`/`time.sleep` and `RequestDeadline`'s timer with one fake
  clock. The fake transport delays a response by advancing that clock, which
  fires the deadline timer; like the real adapter, a cancelled read then fails
  with a closed socket. Two further tests use a real connection: one against
  a local socket that accepts and never answers, one whose name resolution
  stalls until the test releases it. Each checks the wait ends with `unknown`
  and `RequestCancelled` well before the 10 s socket timeout or the 30 s
  release. Against `main`, five fake-clock and both real-connection cases
  fail. A unit test checks that the deadline event's blocking `wait` returns
  once an enclosing cancellation is set.

## Evidence limits

Local tests only; no stage or production run. The real-connection Python
tests use wall time but only for a loose upper bound; their outcome does not
depend on timing, because the server never answers and resolution never
finishes. Python's calling thread checks an enclosing cancellation every
10 ms, so it can return about that much after one. A read abandoned at the
deadline keeps its worker thread until the request observes the cancellation:
at once for an open socket, or when resolution or connection setup returns.
