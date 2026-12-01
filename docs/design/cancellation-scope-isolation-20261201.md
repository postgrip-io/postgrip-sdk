# Cancellation scope isolation across concurrent branches

Implements SDK issue #158. Status: implemented in TypeScript and Python with
local regression evidence.

## Problem and scope

`CancellationScope.nonCancellable`/`non_cancellable` pushed onto one mutable
stack per workflow runtime (`WorkflowRuntime.cancellationScopes` in TypeScript,
`_WorkflowRuntime.scopes` in Python). Concurrent branches of the same workflow
(`Promise.all`, `asyncio.gather`) share that stack, so:

- a sibling started while another branch is shielded observes
  `non_cancellable`: after cancellation its `sleep` schedules a new timer
  instead of raising `CancelledFailure`, and `cancellationRequested()` reports
  `false`;
- overlapping scopes that exit out of order pop each other's entries, leaving
  a branch in the wrong scope for its remaining commands.

Go is not affected: Go workflow bodies run in a single goroutine, `workflow.Context`
has no scope stack or scope-entering API, and `ChildWorkflowOptions.CancellationScope`
is a per-call option. This slice does not change cancellation visibility,
command matching, the [cancellation cleanup replay](cancellation-cleanup-replay-20261117.md)
rules, wire types or public exports.

## Invariant

The cancellation scope is a property of the executing async branch. A scope
applies to the code that enters it and to branches started inside it. A
concurrent sibling started outside a scope never observes it, and leaving a
scope restores only the entering branch's previous scope. Each workflow,
query or update execution starts in the default `cancellable` scope.

## Decisions

- TypeScript keeps the innermost scope in a module `AsyncLocalStorage`,
  entered with `run(scope, fn)`. The runtime record no longer carries a scope
  stack. Python keeps it in a `contextvars.ContextVar`, set and reset around
  the scoped call; each `asyncio` task copies the context it was created in.
  Both are the language's existing per-branch propagation mechanism, already
  used for the workflow runtime itself.
- `runInWorkflowRuntime`/`run_in_workflow_runtime` reset the scope to
  `cancellable`, so a replayed query or update does not inherit the caller's
  scope.
- Commands still read the scope synchronously when issued and pass it to the
  Agent, so suspension precedence for shielded cleanup is unchanged.

## Ownership and compatibility

The workflow facade (`typescript/src/agent/workflow.ts`,
`python/src/postgrip/agent/workflow.py`) owns scope propagation; Agent
orchestration and the `_replay` model are unchanged except that TypeScript's
Agent no longer initializes the removed private stack field. The TypeScript
and Python release notes record the fix. No generated
files, public exports or histories change. Workflows that only used scopes
sequentially behave identically. A workflow whose sibling branch previously
inherited a shielded scope by accident now observes cancellation in that
branch; with a recorded history this can surface as a determinism failure
where the old run scheduled a command that the corrected code no longer
issues.

## Validation

`typescript/test/agent/cancellation-scope-isolation.test.ts` and
`python/test/agent/test_cancellation_scope_isolation.py` cover a sibling
created during a shielded scope, overlapping scopes exiting out of order,
inheritance by branches started inside a scope, and real Agent dispatch of a
cancelled workflow whose shielded cleanup runs beside a cancellable timer:
only the cleanup activity is scheduled and the task blocks on it. These fail
before the change. Existing cancellation replay suites must still pass. No
managed-stage run is part of this slice; local transport fixtures are not live
evidence.
