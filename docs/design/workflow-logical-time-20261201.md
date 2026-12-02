# Workflow logical time in Go and Python

Implements SDK issue #166 and the Go and Python part of slice 4 (logical
clock) of [deterministic workflow replay](workflow-replay-conformance.md).
Status: implemented with local regression evidence. TypeScript and the shared
fixture clock steps are delivered by
[TypeScript workflow time](typescript-workflow-time-20261201.md). Python's
positional update boundaries and clock steps at them, including rule 3 below,
are delivered by [update boundary replay](update-boundary-replay-20261201.md).

## Problem and scope

Go `workflow.Context.Now()` promises time that is durable across replays, but
`newWorkflowContext` captured `time.Now()` once per workflow task. Python
`workflow.now()` returned `datetime.now(timezone.utc)` on every call. The same
history therefore produced different time values, and a workflow that
branched or built command arguments from the time could take a different
branch or schedule a different command on redelivery.

This slice moves Go and Python to the logical clock that the conformance
design specifies. TypeScript exposes no workflow time API today; adding
`workflowInfo().now` stays in the conformance design's slice 4 and is not
implemented here. Contracts, wire types, history events and runtime-service
behavior do not change: the server already records `created_at` on every
history event and a `WorkflowExecutionStarted` event at creation.

## Invariant

Workflow time is a function of the history position the replay has reached.
Two replays of the same history read the same value at the same code point,
whatever the wall time or task-state timing when they run.

## Decisions

The replay model owns the clock (`go/agent/internal/replay`,
`python/src/postgrip/agent/_replay.py`), following the conformance design's
logical-clock rules:

1. It starts at `created_at` of the first `WorkflowExecutionStarted` event;
   without one, at the source workflow task's `created_at` (the workflow task
   for workflow tasks, the source task for query and update replay).
2. It advances, never backwards, to the `created_at` of each command event the
   executing owner consumes, of the `TimerFired` event when the workflow
   resolves a fired timer, of the cancellation request when it is first
   observed, and in Go of each update boundary it applies.
3. In Go, a fired timer first applies, in deferred mode, the update boundaries
   recorded before its `TimerFired` event, so their handlers observe the same
   time whether or not the fire was recorded when they replayed. A pending
   update with a registered handler recorded before the fire stops replay at
   its boundary (suspension), as a pending update before a command does, so
   the update task's live handler runs before the fire and observes the time
   its completed replay later observes. Python still
   replays completed updates at handler registration (conformance slice 3), so
   positional update boundaries and rule 3 do not apply there yet.
4. Activity and child completion, signals and unconsumed events never move it.
5. Values are UTC truncated to whole milliseconds. Python parses RFC 3339
   timestamps with any fractional precision.

Go `Context.Now()` returns `Replay.Now()`; without any start time it is the
zero `time.Time`. Python `workflow.now()` reads the runtime's `now` callable,
bound to `WorkflowReplay.now`; without any start time it is `datetime.min` in
UTC. Scheduling a new timer is a once-only side effect, so its `fireAt`
remains wall time plus the duration in both languages.

Cancellation visibility is unchanged: Go still observes a recorded request at
the first durable command, and Python at its positional boundary. The clock
follows whichever observation the language makes.

## Ownership and compatibility

The pure replay models own clock state and contain no I/O; the Go worker and
Python Agent pass the fallback start time, call the clock's timer-fire hook,
and expose `Now()`/`now()` through the workflow context. No public names are
removed. Go adds replay-internal methods (`StartClockAt`, `Now`, `TimerFired`,
`ObserveTimerFired`, `NextUpdateBefore`) in an internal package. Python's
private `_WorkflowRuntime` gains a defaulted `now` field and `WorkflowReplay`
an optional `started_at` argument.

Observable change: workflow time now reads the recorded workflow start and
event times instead of the current wall time. A long-running workflow that
compared `Now()` against a deadline without durable progress no longer sees
time pass until replay consumes a later event; such code needs a timer.
Workflows that recorded commands built from wall time will diverge on replay
if those arguments are identity-checked (activity type, workflow type, timer
duration); arguments themselves are not compared.

## Validation

- Go: `go/agent/internal/replay/clock_test.go` covers start, fallback,
  truncation and time-zone normalization, command, fire, update and
  cancellation advancement, ignored activity completion and signal events,
  never moving backwards, and equal values across replays.
  `go/agent/worker/logical_time_test.go` dispatches the same history twice
  through `runWorkflow` and asserts identical clock values and identical
  scheduled commands whose arguments depend on the clock, the task-creation
  fallback, an update recorded between `TimerStarted` and `TimerFired`
  observing the same value before and after the fire is recorded, and a live
  update task accepted before the fire observing the value its completed
  replay later observes.
- Python: `python/test/agent/test_logical_time.py` dispatches the same
  history twice through the Agent and asserts identical `workflow.now()`
  values and commands, the task-creation fallback, and replay-model clock
  rules.
- All fail before the change. Shared JSON fixtures in `test/fixtures/replay/`
  did not carry clock steps in this slice, because TypeScript had no clock to
  run them; [TypeScript workflow time](typescript-workflow-time-20261201.md)
  added them. No managed-stage run is part of this slice; local transport
  fixtures are not live evidence.
