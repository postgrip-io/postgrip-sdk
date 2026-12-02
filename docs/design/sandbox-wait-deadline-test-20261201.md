# Deterministic sandbox wait deadline test

Implements SDK issue #182. Status: implemented in Go tests; local validation
only.

## Problem and scope

`TestWaitUntilRunningReportsTheLastObservedState` in
`go/agent/client/sandbox_client_test.go` called `SandboxClient.WaitUntilRunning`
against a loopback `httptest` server on the real clock, with a 50 ms `Timeout`
and a 1 ms `PollInterval`, and asserted that the timeout error names
`provisioning`. `WaitUntilRunning` bounds each request by the wait deadline, so
when a loaded runner held the first GET for more than 50 ms the request failed
with the deadline. Nothing had been observed, so the error reported
`last observed state: unknown` and the assertion failed. It failed in two of
seven CI runs on PR #176, both in the `go` job, once under "Vet and test
standalone module" and once under "Enforce package coverage floors".

The flake reproduces on demand. Delaying the fake server's response by 60 ms
fails every run with the CI message. Without changing the test, pinning the race
build of `origin/main` to one CPU next to 20 busy loops and running
`-test.count=200 -test.cpu=1` failed 8 of 200 runs.

This slice changes only the Go test. TypeScript and Python have matching tests
with 20 ms timeouts. Their fake transports answer in-process and do not wait on
a socket. The TypeScript wait does not report the state at all when the
deadline lands during a request: the aborted fetch rejects with its own error.
The Python wait does not bound its requests by the deadline. Those behaviors
were outside this issue; [sandbox wait deadline parity](sandbox-wait-deadline-parity-20261201.md)
(#199) aligns both with Go.

## Is the production behavior a defect?

No. `Timeout` bounds the whole wait, including its requests (see the comments
in `WaitUntilRunning`). When the deadline expires before any GET returns, there
is no observed state to report. The error then says
`last observed state: unknown`, wraps the request's deadline error as its
cause, and the call returns a nil `*Sandbox`. Making a first observation
regardless of the deadline would let one slow request outlast the configured
bound, which the existing deadline design rejects. Inventing a state would make
the message false. The `WaitUntilRunning` doc comment now states this case.

## Invariant

When the wait expires after at least one successful read, the error names the
state from the latest read and the call returns that record. This holds whether
the deadline lands between polls or during a later request. When the deadline
expires before any read succeeds, the error says `unknown` and wraps the deadline
error. In every case the call returns at the configured timeout.

## Test design

The test runs each case in a `testing/synctest` bubble. Its `http.Client` has an
in-process `RoundTripper`, the pattern already used by `upload_timeout_test.go`.
Inside the bubble, `time.Now`, the ticker, the deadline timer and the request's
`context.WithDeadline` all use the bubble's fake clock. Fake time advances only
while every goroutine in the bubble is durably blocked. A request the handler
answers therefore completes at the same fake instant it started, however loaded
the runner is, and the deadline cannot overtake it. This is the injected clock
the issue asks for. Production code gains no clock seam, and the timeout is not
raised.

The cases cover both ways the wait can expire after an observation, and the
case where nothing was observed:

| Case | Transport | Asserted error state | Cause | GETs |
| --- | --- | --- | --- | --- |
| deadline between polls | every GET returns `provisioning` | `provisioning` | none | more than one |
| deadline during a later poll | GET 1 returns `provisioning`, GET 2 blocks until its context ends | `provisioning` | `context.DeadlineExceeded` | 2 |
| deadline before the first observation | GET 1 blocks until its context ends | `unknown` | `context.DeadlineExceeded` | 1 |

Each case also asserts that fake elapsed time equals the 50 ms timeout exactly.
It also asserts that the full message is `sandbox sbx_1 was not running within
50ms (last observed state: <state>)`, and that a record is returned exactly when
a state was observed. This tightens the original substring check for
`provisioning`.

## Evidence limits

Validation is local. Replacing the reported state with `unknown` in
`sandboxWaitTimeout` fails both `provisioning` cases, so the test still guards
that rule. The rewritten test passed 200 race-enabled runs, pinned to one CPU
next to 20 busy loops. Under the same load the old test failed 8 of 200 runs.
A green CI run shows only that this run passed. The tests contact no live
service.
