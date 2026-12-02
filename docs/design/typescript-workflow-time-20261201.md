# TypeScript workflow time and shared clock fixtures

Implements SDK issue #184: the TypeScript part of slice 4 (logical clock) of
[deterministic workflow replay](workflow-replay-conformance.md). It extends
[workflow logical time](workflow-logical-time-20261201.md), which delivered Go
and Python. Status: implemented with local regression evidence. The update
boundary difference described below closed with
[update boundary replay](update-boundary-replay-20261201.md), which also added
update-boundary steps to the shared fixtures.

## Problem and scope

The TypeScript guide told workflow authors to replace `Date.now()` with
`workflowInfo().now`, and the sandbox rejected `Date.now()` and `new Date()`
with a pointer to `workflowInfo()`. `WorkflowInfo` had no `now`, so a workflow
that followed the guide read `undefined` and threw a `TypeError` on first use.
TypeScript had no replay-stable time at all, while Go and Python already read
a logical clock. The shared replay fixtures in `test/fixtures/replay/` had no
clock steps, so nothing checked that the three languages agree.

This slice adds the clock to TypeScript, exposes it as `workflowInfo().now`,
and adds clock steps to the shared fixtures that every language's replay
conformance test runs. Contracts, wire types, history events and
runtime-service behavior do not change.

## Invariant

Workflow time is a function of the history position the replay has reached.
For the same history and the same consumed position, Go, Python and TypeScript
read the same UTC millisecond instant, whatever the wall time when they run.

## Decisions

The TypeScript replay model (`typescript/src/agent/_replay.ts`) owns the clock
and follows the rules of the logical-time design:

1. It starts at `created_at` of the first `WorkflowExecutionStarted` event;
   without one, at the source workflow task's `created_at` (the workflow task
   for workflow tasks, the source task for query and update replay).
2. It advances, never backwards, to the `created_at` of each command event the
   executing owner consumes, of the `TimerFired` event when the workflow
   resolves a fired timer, and of the cancellation request when it is first
   observed.
3. Activity and child completion, signals and unconsumed events never move it.
4. Values are UTC truncated to whole milliseconds. RFC 3339 timestamps with any
   fractional precision and offset parse; a timestamp without an offset is
   UTC, as in Python.

TypeScript replays updates as Python does: completed updates run at handler
registration (conformance slice 3 is not implemented in either), so it does not
advance to update boundaries. Go applies update boundaries at their recorded
positions and moves its clock to each one, including the boundaries before a
timer fire. That is the one remaining cross-language clock difference, and it
closes with slice 3 in TypeScript and Python.

`workflowInfo()` gains `now: Date`, a new `Date` per call, as the conformance
design specifies; the existing `WorkflowInfo` object is already built per call,
so no separate `now()` function is added. Without any recorded start time it is
`0001-01-01T00:00:00.000Z`, the instant of Go's zero `time.Time` and Python's
`datetime.min` in UTC. The Agent passes `task.created_at` (workflow tasks) or
the source task's `created_at` (query and update tasks) as the fallback, calls
the timer-fire hook where a replayed timer resolves as fired in workflow and
query replay, and binds the runtime's `now` to the replay. A new timer's
`fireAt` stays wall time plus the duration.

The sandbox messages for `Date.now()` and `new Date()` now say
`use workflowInfo().now for workflow time, or an activity for wall time`.

## Shared fixture clock steps

Fixtures gain an optional top-level `started_at` and three step kinds, run by
`go/agent/internal/replay/fixtures_test.go`,
`python/test/agent/test_replay_conformance.py` and
`typescript/test/agent/replay.test.ts`:

- `now` expects the clock formatted as `YYYY-MM-DDTHH:MM:SS.sssZ`, or `none`.
- `timer_fired` with `timer` expects `fired`, then resolves the fire, or
  `not_fired`.
- `cancellation` expects `requested` or `not_requested`.

Each language formats its own clock value into that string, so the fixtures
compare the instant, not a language's formatting. Go observes a recorded
cancellation at the first check wherever it sits, while TypeScript and Python
observe it only after the commands recorded before it are consumed, so the
fixtures read cancellation only where every language agrees. Update
boundaries are not clock steps until slice 3 aligns update replay.

The new fixtures are `clock-consumed-history.json` (start with nanosecond
digits and an offset, an ignored task fallback, command, fire and
cancellation advancement, ignored activity completion and signal events, a new
command after cancellation), `clock-never-backwards.json` (an earlier command
time, an unfired timer, no cancellation) and `clock-task-fallback.json`.

## Ownership and compatibility

The pure replay model owns clock state and performs no I/O; the Agent passes
the fallback start time and calls the timer-fire hook; `workflow.ts` exposes
the value. The module stays unexported from package entry points.

Observable change: `WorkflowInfo` has a new required `now` field. Code that
constructs a `WorkflowInfo` literal must add it; code that reads
`workflowInfo()` is unaffected. Workflows can now branch on time
deterministically. No public name is removed.

## Validation

- `typescript/test/agent/logical-time.test.ts` dispatches the same history
  twice through the Agent and asserts identical `workflowInfo().now` values and
  identical scheduled commands built from them, the task-creation fallback, the
  zero instant without a start time, query replay reading the same values and
  the source task fallback, timestamp parsing, replay-model clock rules, a new
  `Date` per read, and the sandbox message.
- The three new shared fixtures pass in Go, Python and TypeScript, and an
  altered clock expectation fails all three runners.
- Before the change, the TypeScript test and the TypeScript fixture runs fail
  (`workflowInfo().now` is `undefined`, `replay.now` does not exist). Go and
  Python clock behavior is unchanged; their runners only gain the new steps.
- No managed-stage run is part of this slice; local fixtures are not live
  evidence.
