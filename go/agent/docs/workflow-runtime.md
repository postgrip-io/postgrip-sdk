---
title: Workflow runtime
layout: default
nav_order: 5
---

# Workflow runtime

The PostGrip workflow runtime is *durable*: a workflow body can run for hours or days, survive worker restarts, recover from failed activities with retries, and react to signals delivered while it was paused. This page explains how that works in the Go SDK so you can write workflows that behave correctly under all of those conditions.

## The replay model

Every time the runtime service hands a workflow task to a worker, the worker:

1. Fetches the **full durable history** of the workflow from the runtime service. The fetch stays within the connection's [history limits](https://github.com/postgrip-io/postgrip-sdk/blob/main/docs/configuration.md#agent-history-pagination); a history past them fails the run with the non-retryable `WorkflowHistoryLimitExceeded` failure, so continue as new before reaching them.
2. Builds an in-memory cursor (`internal/replay.Replay`) over that history.
3. Constructs a fresh `workflow.Context` and **runs your workflow body from the top**, passing it that context.
4. Each call from your body to `ctx.Sleep`, `ctx.ExecuteActivity`, `ctx.ExecuteChildWorkflow`, or `ctx.GetSignalChannel().Receive()` consults the replay cursor before doing anything new.

The cursor walks the recorded commands in history order. What happens at each call:

| Replay state for this command                                    | What happens                                                          |
|:-----------------------------------------------------------------|:----------------------------------------------------------------------|
| History records this exact command, and it completed             | The persisted result is decoded into your `target`.                   |
| History records this exact command, still in flight              | The body returns `*workflow.Suspended`.                                |
| History is exhausted past this point                             | The worker enqueues a fresh command and the body returns `*workflow.Suspended`. |
| History records a *different* command at this position           | The worker raises a non-retryable `WorkflowDeterminismViolation` failure. |

Commands must be issued in the order history recorded them, across all kinds:
a timer issued where history recorded an activity is a determinism violation,
and so is a command whose kind has no recorded events left while another kind
still does. A mismatched command leaves the recorded event unconsumed. A
determinism violation is sticky: the workflow task, or the query or update
task replaying it, fails with it even if your code catches the error and then
returns, suspends, continues as new or returns another error.

A workflow that completes or continues as new must have replayed every command
it recorded: a recorded command left over is a `WorkflowDeterminismViolation`,
as is a query replay that returns with one left over. Commands an update
handler issued belong to that update, not to the workflow body; the agent
reads each one's owner from its command task before replay. A replayed update
handler replays only its own commands, and a command beyond them is a
`WorkflowDeterminismViolation`; a live update handler replays the commands it
issued on an earlier delivery of its task, then schedules new ones.

When the body returns `Suspended`, the worker calls `BlockTask` on the runtime service. The workflow task moves to the **blocked** state — *not* failed. The runtime service redelivers the task whenever a dependency resolves (an activity completes, a timer fires, a signal arrives), at which point the worker re-runs your body from the top with fuller history.

{: .important }
> **Workflow bodies must be deterministic.** Because the body re-runs on every redelivery, anything that varies between runs — calling `time.Now()` directly, reading wall-clock-driven random IDs, iterating a map and using order to schedule commands — will eventually produce a `WorkflowDeterminismViolation`. Use `ctx.Now()` for time, deterministic IDs for any per-step identifiers, and stable iteration order (e.g. sort keys) when looping.

## Workflow time

`ctx.Now()` returns logical time derived from durable history, not wall time.
It starts at the workflow's `WorkflowExecutionStarted` event (or, when history
has none, the workflow task's creation time) and moves forward, never back,
to the recorded time of each command the replay consumes, each fired timer the
workflow resolves, each update boundary applied and the cancellation request
once observed. An update recorded before a timer's fire applies first, at its
own time; while such an update is still pending, replay stops at it instead of
resolving the timer. Values are UTC, truncated to whole milliseconds, so every replay of
the same history observes the same time at the same point and takes the same
time-dependent branch. Activity and child outcomes and signals do not move it:
after them it still shows the latest consumed event. A new timer's deadline is
scheduled from wall time. Workflows that need the current wall time call an
activity.

## Activities

Activities are the right place for non-deterministic work: HTTP calls, database queries, anything that touches the outside world or wall-clock state.

```go
func MyWorkflow(ctx workflow.Context, args []any) (any, error) {
    var resp ApiResponse
    err := ctx.ExecuteActivity("FetchUser", []any{userID}, &resp, &workflow.ActivityOptions{
        LeaseTimeoutSeconds: 30,
        Retry:               &workflow.RetryPolicy{MaximumAttempts: 5},
    })
    if err != nil {
        return nil, err
    }
    return resp.Name, nil
}
```

The runtime service handles retries based on `RetryPolicy`. From the workflow body's perspective, `ExecuteActivity` either eventually returns the activity's result or returns the failure that exhausted retries — it doesn't matter how many attempts happened underneath.

If the activity returned a `failure.Application` with `NonRetryable: true`, the runtime service skips retries and surfaces the failure immediately. Use `failure.NewNonRetryable(...)` from inside an activity for permanent errors (validation failures, "not found", etc.).

### Published error text

When an activity, workflow, query or update returns an error, the worker publishes its text as the task's fail reason and failure message; a block reason is published as well. It first sanitizes that text: control characters become spaces, recognized credentials (`Bearer`/`Basic` credentials, `token=`/`password:`-style values, private key blocks and PostGrip tokens) become `[REDACTED]`, and the text is cut to 2048 code points ending in `... [truncated]`. `failure.ToInfo` and the error your code returns are unchanged, as are the failure type and details. The [sanitization design](https://github.com/postgrip-io/postgrip-sdk/blob/main/docs/design/task-error-sanitization-20261201.md) owns the exact rules, which every SDK language shares. It is not a secret scanner: keep other secrets out of error text.

## Timers

`ctx.Sleep(d)` is not `time.Sleep`. It enqueues a durable timer task with the runtime service:

```go
if err := ctx.Sleep(10 * time.Minute); err != nil {
    return nil, err
}
```

The first time your body reaches that line, the timer is enqueued and the body returns `Suspended`. When the timer fires, the runtime service redelivers, your body re-runs, and on the second pass `ctx.Sleep` sees the recorded `TimerFired` event and returns nil immediately so execution continues past the sleep.

The `duration` argument is part of the determinism check — varying it between runs raises a violation.

## Child workflows

`ctx.ExecuteChildWorkflow` schedules a separate workflow execution and waits for its result. The semantics mirror `ExecuteActivity` (history-recorded, suspends, returns result on the lease that observes completion) but the child runs its own replay loop.

## Signals

Signals are inputs sent into a running workflow from outside. Workflow code receives them through a channel:

```go
ch := ctx.GetSignalChannel("ready")
args, err := ch.Receive(ctx)
if err != nil {
    return nil, err
}
```

`Receive` is **non-blocking** in the traditional sense. On replay, the channel is pre-seeded with every signal recorded in history; `Receive` drains the buffer one entry per call. When the buffer empties, `Receive` returns `Suspended`. The worker blocks the task; the runtime service redelivers when a new signal arrives; the next replay re-seeds the buffer with the additional signal and the body proceeds.

This means: **`Receive` doesn't actually wait for new signals during a single workflow execution.** It returns whatever's already buffered, then suspends until the runtime service has more.

## ContinueAsNew

Long-running workflows accumulate history. Eventually that history gets big enough to make replay slow and history-fetch round-trips expensive. The fix is `ContinueAsNew`: enqueue a new run with a fresh history, then end the current run.

```go
func LongRunner(ctx workflow.Context, args []any) (any, error) {
    // JSON numbers in untyped workflow args decode as float64.
    counter := float64(0)
    if len(args) > 0 {
        counter = args[0].(float64) // This workflow accepts one numeric counter.
    }
    for i := 0; i < 1000; i++ {
        // ... do work, schedule activities, etc.
        counter++
    }
    if counter < 1_000_000 {
        return nil, ctx.ContinueAsNew(workflow.ContinueAsNewOptions{
            Args: []any{counter},
        })
    }
    return counter, nil
}
```

`ContinueAsNew` is modeled as an error sentinel internally so workflow code can `return` it directly. The worker recognizes the sentinel, enqueues the successor with the supplied arguments, then completes the old task with a reference to the new task. An omitted workflow ID selects a stable successor ID derived from the current task ID; the workflow type and queue default to the current values. These are two requests, not an atomic transaction: the successor can start before the old completion is persisted. Failed requests leave the old task for lease expiry and redelivery. The successor is sent with an `Idempotency-Key` of `continue-` and the SHA-256 hex digest of the current task ID, as in every SDK, so a redelivery resends an identical request and the server answers the first successor. The server keeps a key for 24 hours and scopes it to the sending Agent credential and its namespace/queue allowlists. Outside that scope, such as a redelivery to a runtime with another Agent identity, the server's workflow-ID reuse check answers `409 CONFLICT` for the derived successor ID while its run exists, and the agent adopts that run as the successor. An explicit successor workflow ID is never adopted: that conflict leaves the current task for redelivery. Under the default reuse policy a successor that already failed can be started again. Customer workflow bodies return `nil, ctx.ContinueAsNew(...)`.

## Cancellation

When the runtime service receives `WorkflowCancellationRequested`, the next replay will see that history event. `ctx.Sleep`, `ctx.ExecuteActivity`, and `ctx.ExecuteChildWorkflow` all check for cancellation before scheduling new commands and return `*failure.Cancelled` if requested. Customer code can check with `failure.IsCancelled(err)`.

To cancel from the client side: `handle.Cancel(ctx, "reason")`.

For activities to know about cancellation, the activity body should respect `ctx.Done()` on its `context.Context` — that's the standard Go cancellation channel, propagated through.

## What happens on worker crash

If the worker crashes mid-task, the runtime service notices via heartbeat-loss and redelivers the task to another worker. Replay does the rest: the new worker runs your body from the top, sees the same history, and continues from where the previous worker left off.

This is why workflow bodies must be idempotent under re-invocation. If your body has a side effect outside of `ctx.ExecuteActivity` (e.g. directly hitting a database from the workflow body), it will run again on every redelivery.

## Querying state

Workflow bodies can register read-only query handlers:

```go
ctx.SetQueryHandler("status", func(args []any) (any, error) {
    return currentStatus, nil
})
```

Queries don't trigger any commands — they read in-memory state during replay. The runtime service routes a `query:<name>` task to the worker, which replays the workflow up to the registration point and invokes the handler.

## Updates

Updates are like signals but synchronous from the client's perspective. The
worker replays completed update events before invoking the current handler, so
captured workflow state is reconstructed consistently before the caller receives
the result.

On replay, each completed update runs its handler with its recorded arguments
at its position in history: after the commands recorded before it have
replayed, and before any command recorded after it. Registering a handler
applies the updates replay has already reached. A failed update is skipped.
Before the next command, an update that is still pending suspends the body
until it finishes, whether or not its handler is registered yet, and a
completed update whose handler is not registered by then is a
`WorkflowDeterminismViolation`. TypeScript and Python apply updates at the same
positions.

## Activity timeout options

A positive `ActivityOptions.StartToCloseMs` takes precedence over
`LeaseTimeoutSeconds` and rounds up to whole seconds for the activity task lease.
If it is zero, the explicit lease setting or server default remains in effect.
This matches the TypeScript/Python start-to-close option mapping. The current
server renews the lease on heartbeats; this option does not impose a hard
wall-clock execution deadline while the activity keeps heartbeating.
`HeartbeatTimeoutMs` is reserved and does not configure a separate heartbeat
deadline. Activity heartbeats and milestones still record progress.
