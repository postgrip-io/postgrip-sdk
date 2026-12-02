# Update boundary replay in TypeScript and Python

Implements SDK issue #200 as slice 3.1 (positional boundaries) of
[deterministic workflow replay](workflow-replay-conformance.md). It closes the
cross-language clock difference that
[workflow logical time](workflow-logical-time-20261201.md) and
[TypeScript workflow time](typescript-workflow-time-20261201.md) left open.
Status: implemented with local regression evidence.

## Problem and scope

Go applies each workflow update at its recorded history position and moves
its logical clock to it. TypeScript and Python ran every completed update as
soon as workflow code registered its handler, before replaying the commands
recorded ahead of the update, and ignored `WorkflowUpdateAccepted`. So:

- workflow code between registration and the next command saw an update's
  effect that the run which recorded that command had not seen;
- `workflowInfo().now` and `workflow.now()` never moved to an update, so a
  handler, and code after it, read a different time than in Go for the same
  history;
- the shared replay fixtures could not express update boundaries.

This slice applies updates at their boundaries in TypeScript and Python, steps
their clocks there and adds update-boundary steps to the shared fixtures. Go's
boundary model already behaves this way; Go changes only where the design
orders a pending boundary before the missing-handler check. Contracts, wire
types, history events and runtime-service behavior do not change.

Slice 3.2 owns the rest of slice 3: live update handlers in TypeScript and
Python update tasks, handler execution contexts and per-context cancellation
scopes, awaited marked handlers, the signal handler rule, the
`update-handler-started` marker, `WorkflowUpdateConflict`, replay of marked
failed handlers, strict application in the completion check, and bounding
replayed handlers to their recorded segment.

## Invariant

An update applies at the same history position in every language and every
replay: after the body has consumed the commands recorded before it, and
before any command recorded after it. Applying it moves the clock to its
boundary, so the handler and the code after it read the same time in Go,
TypeScript and Python.

## Decisions

The replay models (`typescript/src/agent/_replay.ts`,
`python/src/postgrip/agent/_replay.py`) build the ordered update list the
design specifies: an entry per accepted event, completed or failed by the
matching terminal event, and a legacy entry for a terminal event without an
accepted event, positioned at its earliest owned command or else at the
terminal event. Entries keep acceptance order, including overlapping ones. The
models expose `nextUpdateBefore(limit)` / `next_update_before(limit)` (the next
entry when it precedes the earliest unconsumed body command, and the limit),
`consumeUpdate` / `consume_update` (which moves the clock to the boundary),
the handler-active check, the `TimerFired` index of a timer, and the recorded
determinism error for a completed entry without a handler. They perform no I/O.

The Agents own the handler registries and apply boundaries
(`WorkflowHandlers.applyUpdates` / `apply_updates`):

- **Strict**, before each activity, timer or child command, in workflow and in
  query and update replay. A failed entry is consumed without running a
  handler. A pending entry stops the invocation: the workflow task blocks, and
  query or update replay stops there. A completed entry without a registered
  handler is a sticky determinism error.
- **Deferred**, after each replayed command whatever its outcome, on update
  handler registration, and before a `condition` predicate is evaluated. It
  applies entries the same way but stops without error at a pending entry or a
  missing handler.
- A replayed timer that fired first applies, in deferred mode, the entries
  recorded before its `TimerFired` event; a pending entry there with a
  registered handler stops the invocation. Only then does the clock move to the
  fire time.
- Boundaries apply only from the body, never while a replayed handler runs.

A completed entry's handler runs with the recorded arguments as the owner of
its own command events, so a command it issues consumes its own recorded
segment or is a determinism error. With no handler-started marker yet, every
entry is unmarked, so handlers are invoked as each language's previous release
invoked them: a TypeScript `async` handler runs synchronously up to its first
`await` and is not awaited, and a Python `async def` handler's coroutine is
closed without running. A handler's control-flow errors (suspension, a ready
interaction, cancellation, lost lease, a recorded determinism error) propagate
unchanged; otherwise its leftover owned commands are a determinism error, and an
application error it raised propagates as before.

A recorded cancellation is not observed while an unapplied boundary precedes
it, so the update's handler and the code after it see the state the request
originally found.

Go's strict application now suspends at a pending entry before checking for a
handler, as the design orders. Previously a pending update whose handler was
not registered yet failed the workflow with a determinism error, even though
its update task could still fail without running a handler and leave nothing
to replay.

Update tasks keep running their handler after replay, outside the workflow
runtime; replay now stops at the task's own pending boundary instead of at the
next unrecorded command.

## Shared fixtures

Fixtures gain an `update` step, run by
`go/agent/internal/replay/fixtures_test.go`,
`typescript/test/agent/replay.test.ts` and
`python/test/agent/test_replay_conformance.py`. It reads the next boundary the
replay has reached, bounded by the `TimerFired` event of an optional
`before_fire` timer, checks an optional `name`, consumes a completed or failed
entry and expects `completed`, `failed`, `pending` or `none`. `now` steps after
it assert the clock step. The new fixtures are `update-boundary-clock.json`
(not applied before an earlier command, completed, failed and pending entries
and their clock steps), `update-before-timer-fire.json` and
`update-before-timer-unfired.json` (an update between `TimerStarted` and
`TimerFired` observes the same time with and without the fire),
`update-legacy-position.json` (a legacy completion-only entry replayed through
its owned command) and `update-overlap-order.json` (acceptance order).

Cancellation steps stay where every language agrees: Go still observes a
recorded cancellation at the first check, so the boundary-before-cancellation
rule is covered by TypeScript and Python unit tests.

## Ownership and compatibility

The replay models own boundary order, consumption and the clock; the Agents
own handler registries and decide when to apply; `workflow.ts` and
`workflow.py` call the runtime's condition hook before evaluating a predicate.
The `_replay` modules stay unexported, and no public name changes.

Observable changes in TypeScript and Python:

- A completed update's handler runs at its recorded position, and code between
  handler registration and the first command recorded after the update no
  longer sees its effect.
- The clock moves to each applied update boundary.
- A pending update before the body's next command blocks the workflow task, and
  a completed update whose handler is not registered by the next command is a
  `WorkflowDeterminismViolation`, as in Go.
- A cancellation recorded after an update is observed only once that update has
  applied.

Go: a pending update without a registered handler now blocks the workflow task
instead of failing it.

The runtime wakes a blocked workflow task when an update completes but not when
it fails, so a body blocked behind a pending update that then fails waits for
another wake-up. The conformance design records this as an open gap for web
coordination; Go already suspends at pending boundaries.

## Validation

- `typescript/test/agent/update-boundaries.test.ts` and
  `python/test/agent/test_update_boundaries.py` dispatch workflows through the
  Agent: a completed update applies after the command recorded before it and
  its handler reads the boundary time; an update before a timer fire reads the
  same time with and without the fire; a pending update blocks before the next
  command; a completed update without a handler fails with
  `WorkflowDeterminismViolation`; a query sees an update recorded after a
  running activity; an update task replays an earlier update and stops at its
  own boundary; cancellation is not observed before an earlier boundary
  applies; and, in Python, an `async def` handler's coroutine is closed without
  running and without a never-awaited warning.
- `go/agent/worker/workflow_context_test.go`
  `TestPendingUpdateWithoutHandlerSuspendsBeforeCommand` covers Go's order.
- The five new shared fixtures pass in Go, TypeScript and Python.
- Before the change, with the new tests on unchanged sources: 10 TypeScript
  tests fail (the boundary, clock, pending, missing-handler and cancellation
  tests and all five fixtures), 6 Python tests fail and the Python fixture test
  errors on every new fixture, and the Go order test fails. The query and update
  task tests pass before and after.
- No managed-stage run is part of this slice; local fixtures are not live
  evidence.
