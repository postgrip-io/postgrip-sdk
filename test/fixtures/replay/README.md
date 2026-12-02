# Replay conformance fixtures

Shared by the Go (`go/agent/internal/replay`), TypeScript
(`typescript/test/agent/replay.test.ts`) and Python
(`python/test/agent/test_replay_conformance.py`) replay tests, as specified in
[the workflow replay design](../../../docs/design/workflow-replay-conformance.md).

Each file holds a `history` of workflow history events, optional `owners` and
ordered `steps`. `owners` maps a command event's `task_id` to the task that
issued it, as the Agent reads it from the command task's payload; a command
owned by an update task in the history belongs to that update, and every other
command belongs to the workflow body.

A step issues one command (`activity` with `name`, `timer` with `duration_ms`,
or `child` with `workflow_type`) and expects `replay` (a recorded event is
consumed), `new` (no recorded command remains) or `nondeterministic` (a
determinism error, leaving the recorded event unconsumed). A step with `owner`
runs as that update task's handler: replayed by default, or live with
`"live": true`. A `complete` step runs the completion check's leftover test for
the body, and a `handler_done` step runs it for the step's `owner`; both expect
`ok` or `nondeterministic`.

The logical clock has its own steps. A fixture may set `started_at`, the source
workflow task's `created_at`, which starts the clock when history has no
`WorkflowExecutionStarted` event. A `now` step expects the clock as UTC with
milliseconds (`2026-03-01T08:00:00.123Z`), or `none` without a start time. A
`timer_fired` step with `timer` (a `TimerStarted` event's `task_id`) expects
`fired`, and resolves the fire, or `not_fired`. A `cancellation` step expects
`requested` or `not_requested`. Go observes a recorded cancellation at the first
check wherever it sits in history, while TypeScript and Python observe it only
after the body consumed the commands recorded before it, so a fixture reads it
only where every language agrees.

An `update` step reads the next update boundary the replay has reached: the
next entry in history order when it precedes the body's earliest unconsumed
command event and, with `before_fire` (a `TimerStarted` event's `task_id`),
that timer's `TimerFired` event. With `name` it also checks the update name. It
expects `completed` or `failed`, and consumes the boundary, which moves the
clock to it; `pending`, which consumes nothing; or `none` when no boundary has
been reached.
