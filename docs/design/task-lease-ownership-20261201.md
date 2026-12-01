# Tie SDK task execution to lease ownership

Implements SDK issue #165. Status: implemented in TypeScript and Python; Go
already behaves this way and is unchanged.

## Problem and scope

A managed Agent renews each task's lease while running it. PostGrip answers a
renewal with a `409` once the Agent no longer owns the task: `TASK_CANCELLED`,
a message saying the task is terminal, or one saying it is not leased by this
Agent (another Agent leased it after expiry). Server mutation admission
(web `taskservice.AuthorizeMutation`) refuses only a non-owner; ordinary lease
expiry alone does not reject a mutation by the current owner.

[Agent task cancel, D4](agent-task-cancel-20261107.md#d4-cancellation-reaches-the-runtimes-as-a-terminal-409)
made the Go Worker cancel the task context with `errTaskStopped` on that answer
and report nothing. TypeScript and Python only stopped renewing: the handler
kept running, and afterwards the Agent still emitted events and sent complete,
fail or block, relying on the server to refuse them. An activity that did not
call `heartbeat()` ran to completion. A workflow kept replaying and enqueued new
activity, timer and child commands for a task it no longer owned. Recorded
regressions reproduced both in both languages.

This slice changes only the TypeScript and Python Agent runtimes. It does not
change contracts, wire types, the server's lease policy, the renewal interval
([lease timer bounds](typescript-lease-timer-bounds-20261201.md)), or the
handling of transient renewal failures.

## Invariant

Once an Agent learns from PostGrip that it no longer owns a task, it signals
cancellation to that task's work, stops renewing, and sends no further event,
command, completion, failure, block or continuation for it.

## Behavior

- Only a terminal or not-leased `409` (`isTerminalTaskMutation` /
  `is_terminal_task_mutation`, unchanged) is a loss of ownership. Transport
  errors, `5xx` and other answers keep the task running, as in Go: the server
  lets the current owner mutate an expired lease until it is leased again, so
  a local deadline would stop work the server still accepts.
- The signal comes from either the renewal loop or an activity's own
  `heartbeat()` answered that way (including one run from a background task),
  and both paths cancel the work the same way. After it, `heartbeat()` raises
  `CancelledFailure` locally without a request, and activity output (stdout,
  stderr, milestones) is dropped without a request.
- Ownership is checked immediately before every report request, not only on
  entry to a reporting branch, so a loss observed while an earlier report
  (such as the completed event) is pending stops the next one. TypeScript
  also checks after preparation reads and the started event, so a loss
  during them never starts customer code; Python's cancellation already
  interrupts those awaits.
- Only the first loss notice cancels Python work; a second one (renewal and
  heartbeat both answered `409`) must not interrupt cleanup the first started.
- TypeScript: the renewal wrapper owns a per-invocation `AbortController`.
  Activities read it as `ActivityInfo.cancellationSignal` (an additive field).
  The per-replay command scheduler and the workflow `emit` callback reject
  with an internal `LeaseLost` error, so no command is enqueued. The Agent
  awaits the handler cooperatively, as Go awaits `dispatch`, because
  JavaScript cannot interrupt running code; an activity with a lease timeout
  is still bounded by it. The Agent then checks the signal before every
  report and returns quietly.
- Python: the renewal wrapper runs the handler in its own asyncio task and
  cancels it, so activity and workflow code sees `asyncio.CancelledError` at
  its next `await`. The wrapper ends quietly only for its own lease
  cancellation; Agent shutdown or caller cancellation still propagates. A
  per-invocation context variable carries the lease state, so events,
  commands, continuation, completion, failure and block are skipped even if
  user code swallows the cancellation. Synchronous activity code runs on the
  event loop and cannot be interrupted.
- A request already in flight when ownership is lost is still sent; the
  server refuses it, and the existing terminal-409 handling ignores the answer.

Responsibility: `errors` keeps the pure terminal-409 classification; Agent
orchestration owns the lease lifecycle and report gating; the activity facade
exposes the per-invocation signal. No generated binding, transport, signing or
public export changes.

## Validation

`typescript/test/agent/lease-ownership.test.ts` and
`python/test/agent/test_lease_ownership.py` dispatch real activity and
workflow tasks with a one-second lease against a connection that answers
renewals with `409 task is not leased by agent`. Before the fix, the activity
was not signalled and the workflow enqueued an activity after the lease was
lost; Python's activity also sent a second heartbeat. After it, the work is
signalled, renewal stops after one answer, a later heartbeat is answered
locally, and nothing is enqueued or reported. A transient renewal failure still
completes the task. Go's existing `TestHeartbeatTaskCancelledStopsTheTaskWithoutReporting`
covers Go. Run the full TypeScript and Python suites, Go tests and the package
layout check.

## Evidence limits

Local recorded-connection tests only; no stage or production run. Server-side
enforcement of command scheduling by a non-owner is not asserted here.
