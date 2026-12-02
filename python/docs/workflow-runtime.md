# Workflow runtime

The PostGrip workflow runtime is *durable*: a workflow body can run for hours or days, survive agent restarts, recover from failed activities with retries, and react to signals delivered while it was paused. This page explains how that works in the Python SDK so you can write workflows that behave correctly under all of those conditions.

## The replay model

Every time the runtime service hands a workflow task to an agent, the agent:

1. Fetches the **full durable history** of the workflow from the runtime service. The fetch stays within the connection's [history limits](https://github.com/postgrip-io/postgrip-sdk/blob/main/docs/configuration.md#agent-history-pagination); a history past them fails the run with the non-retryable `WorkflowHistoryLimitExceeded` failure, so continue as new before reaching them.
2. Builds an in-memory cursor over that history.
3. Constructs a fresh workflow runtime context and **runs your `@workflow.run` coroutine from the top**.
4. Each `await` inside the coroutine that touches workflow APIs (`workflow.execute_activity`, `workflow.sleep`, `workflow.execute_child`, `workflow.condition`, signal channel reads) consults the replay cursor before scheduling anything new.

The cursor walks the recorded commands in history order. What happens at each call:

| Replay state for this command                                    | What happens                                                          |
|:-----------------------------------------------------------------|:----------------------------------------------------------------------|
| History records this exact command, completed                    | The persisted result is decoded and returned from the `await`.        |
| History records this exact command, still in flight              | The `await` suspends; the agent reports the task as blocked and waits for redelivery. |
| History exhausted past this point                                | The agent enqueues a fresh command and the `await` suspends.          |
| History records a *different* command at this position           | A non-retryable `ApplicationFailure` tagged `WorkflowDeterminismViolation` is raised. |

Commands must be issued in the order history recorded them, across all kinds:
a timer issued where history recorded an activity is a determinism violation,
and so is a command whose kind has no recorded events left while another kind
still does. A mismatched command leaves the recorded event unconsumed. A
determinism violation is sticky: the workflow task, or the query or update
task replaying it, fails with it even if your code catches the error and then
returns, suspends, continues as new or raises something else. Commands issued
concurrently, for example with `asyncio.gather`, are scheduled one at a time in
call order, so history records them in the order replay consumes them. If one
fails to enqueue, the commands issued after it are not enqueued either. The
agent reports the workflow task's outcome only after every command it started
has finished enqueueing.

A workflow that completes or continues as new must have replayed every command
it recorded: a recorded command left over is a `WorkflowDeterminismViolation`,
as is a query replay that returns with one left over. Commands an update
handler issued belong to that update, not to the workflow body; the agent
reads each one's owner from its command task before replay.

When the body suspends, the agent calls `BlockTask` on the runtime service. The workflow task moves to the **blocked** state — *not* failed. The runtime service redelivers the task whenever a dependency resolves (an activity completes, a timer fires, a signal arrives), at which point the agent re-runs your coroutine from the top with fuller history.

!!! warning "Workflow bodies must be deterministic"
    Because the body re-runs on every redelivery, anything that varies between runs — calling `time.time()`, generating wall-clock-driven random IDs, iterating a dict and using insertion order to schedule commands — eventually produces a `WorkflowDeterminismViolation`. Use `workflow.now()` for time, deterministic IDs, and stable iteration order (e.g. sort keys) when looping.

## Workflow time

`workflow.now()` returns logical time derived from durable history, not wall
time. It starts at the workflow's `WorkflowExecutionStarted` event (or, when
history has none, the workflow task's `created_at`) and moves forward, never
back, to the recorded time of each command the replay consumes, each fired
timer the workflow resolves, each update boundary applied and the cancellation
request once observed. An update recorded before a timer's fire applies first,
at its own time; while such an update is still pending, replay stops at it
instead of resolving the timer. Values are UTC, truncated to whole
milliseconds, so every replay of the same history observes the same time at
the same point and takes the same time-dependent branch, as in Go and
TypeScript. Activity and child outcomes and signals do not move it: after them
it still shows the latest consumed event. A new timer's deadline is scheduled
from wall time. Workflows that need the current wall time call an activity.

## The sandbox

The Python SDK ships with an AST-walking sandbox that rejects common nondeterministic APIs at workflow definition load time:

- `time.time()`, `time.monotonic()`, `time.sleep()`
- `asyncio.sleep()`
- `random.*()`
- `uuid.uuid4()`
- Direct `datetime.now()` / `datetime.utcnow()`

When the inspected workflow source contains a banned call, `@workflow.defn`
raises an `ApplicationFailure`. This is a source-level check, not a ban on all
imports in the containing module:

| Don't use         | Use instead                              |
|:------------------|:-----------------------------------------|
| `time.time()`     | `workflow.now()`                         |
| `time.sleep(n)` / `asyncio.sleep(n)` | `await workflow.sleep(n)`     |
| `random.random()` | An activity, or a deterministic seed     |
| `uuid.uuid4()`    | A deterministic ID, or an activity       |

The sandbox is a static check — it can't catch dynamically-imported nondeterministic code (e.g. a helper module that calls `time.time()` internally). Treat it as a guard rail, not a guarantee. If you need randomness or wall-clock time, do it inside an activity where it's allowed.

## Activities

Activities are the right place for non-deterministic work: HTTP calls, database queries, anything that touches the outside world or wall-clock state.

```python
from datetime import timedelta
from postgrip.agent import RetryPolicy, workflow

@workflow.defn
class MyWorkflow:
    @workflow.run
    async def run(self, user_id: str) -> str:
        resp = await workflow.execute_activity(
            "FetchUser",
            user_id,
            schedule_to_close_timeout=timedelta(seconds=30),
            retry_policy=RetryPolicy(maximum_attempts=5),
        )
        return resp["name"]
```

The runtime service handles retries based on `retry_policy`. From the workflow body's perspective, `execute_activity` either eventually returns the activity's result or raises the failure that exhausted retries.

If the activity raised an `ApplicationFailure(non_retryable=True)`, the runtime service skips retries. Use `raise ApplicationFailure(..., non_retryable=True)` from inside an activity for permanent errors (validation, "not found", etc.).

### Published error text

When an activity, workflow, query or update raises, the agent publishes `str(exc)` as the task's fail reason, result message and failure message, and for an activity or workflow also as the `failed` task event message; a block reason is published as well. It first sanitizes that text: control characters become spaces, recognized credentials (`Bearer`/`Basic` credentials, `token=`/`password:`-style values, private key blocks and PostGrip tokens) become `[REDACTED]`, and the text is cut to 2048 code points ending in `... [truncated]`. The raised exception, the failure type and its details are unchanged. The [sanitization design](https://github.com/postgrip-io/postgrip-sdk/blob/main/docs/design/task-error-sanitization-20261201.md) owns the exact rules, which every SDK language shares. It is not a secret scanner: keep other secrets out of exception messages.

## Timers

`workflow.sleep(d)` is not `asyncio.sleep`. It enqueues a durable timer task with the runtime service:

```python
await workflow.sleep(timedelta(minutes=10))
```

The first time your body reaches that line, the timer is enqueued and the `await` suspends. When the timer fires, the runtime service redelivers, your body re-runs, and on the second pass `workflow.sleep` sees the recorded timer and returns immediately so execution continues past it.

## Child workflows

`workflow.execute_child` schedules a separate workflow execution and waits for its result. Same suspension semantics as `execute_activity`; the child runs its own replay loop.

## Signals, queries, and updates

Signals are inputs sent into a running workflow from outside. Queries are read-only state reads. Updates are synchronous-from-the-caller's-perspective handlers that may trigger commands. All three follow the same pattern: a top-level definition declares the name, then `workflow.set_handler` wires it to a method.

```python
from postgrip.agent import workflow, CancelledFailure

# Declare names at module scope so client and worker can reference them.
on_message = workflow.define_signal("on_message")
status = workflow.define_query("status")
replace_messages = workflow.define_update("replace_messages")


@workflow.defn
class MyWorkflow:
    def __init__(self):
        self._messages: list[str] = []
        # Register handlers from __init__ so each new replay re-registers them.
        workflow.set_handler(on_message, self._handle_message)
        workflow.set_handler(status, self._handle_status)
        workflow.set_handler(replace_messages, self._handle_replace)

    async def _handle_message(self, msg: str) -> None:
        self._messages.append(msg)

    def _handle_status(self) -> dict:
        # Query handlers are read-only — don't schedule commands here.
        return {"received": len(self._messages)}

    async def _handle_replace(self, msgs: list[str]) -> int:
        self._messages = list(msgs)
        return len(self._messages)

    @workflow.run
    async def run(self) -> list[str]:
        await workflow.condition(lambda: len(self._messages) >= 3)
        return self._messages
```

`workflow.condition` is the durable equivalent of polling: it suspends until the predicate is true, with the runtime service redelivering the task on every relevant history event.

On replay, each completed update runs its handler with its recorded arguments
at its position in history: after the commands recorded before it have
replayed, and before any command recorded after it. Registering a handler
applies the updates replay has already reached, as do each replayed command and
each `workflow.condition` check, so a handler registered before the first
command sees the updates recorded before it. A failed update is skipped. Before
the next command, an update that is still pending blocks the workflow task until
it finishes, and a completed update whose handler is not registered by then is
a `WorkflowDeterminismViolation`. A replayed handler is called the way it was
first called: an `async def` handler's coroutine is closed without running, so
keep state that a replayed update must restore in a synchronous handler. A
recorded cancellation is observed only after the updates recorded before it
have applied.

From the client side, signals / queries / updates are sent through the workflow handle:

```python
await handle.signal("on_message", "hello")
state = await handle.query("status")
count = await handle.execute_update("replace_messages", ["a", "b"])
```

## Cancellation

Cancellation is observed at the executing workflow's command position in durable
history. Commands recorded before the first cancellation request are matched in
order; after the last such command is consumed, it raises `CancelledFailure`
instead of returning a result or suspending. This includes a timer whose firing
is already recorded. A request before any command raises before scheduling it.
`execute_activity`, `sleep`, `execute_child` and waiting `condition` calls use
this rule; `workflow.cancellation_requested()` reports the same positional visibility.

For cancellation cleanup, guard the `finally` block and explicitly shield its
activity from cancellation:

```python
try:
    await workflow.sleep(timedelta(days=1))
finally:
    if workflow.cancellation_requested():
        async def cleanup():
            await workflow.execute_activity("audit_cancellation")
        await workflow.CancellationScope.non_cancellable(cleanup)
```

Register `audit_cancellation` as an activity. Cleanup may suspend and replay on
another Agent. When it finishes, the original cancellation propagates. Ordinary
suspension also unwinds `finally`, so keep the guard; unconditional cleanup can
run while a workflow is merely waiting. If concurrent commands suspend and observe cancellation together, cancellation
wins after their commands are drained, while pending shielded cleanup still
blocks. A scope applies to the branch that enters it and to branches started
inside it; concurrent `asyncio.gather` siblings started outside it keep their own
scope. Non-cancellable scope suppresses cancellation, not determinism validation. Activities still require idempotency
under at-least-once delivery. Query replay remains read-only and stops at the
cancellation boundary; it does not execute cleanup.

To cancel from the client side: `await handle.cancel("reason")`.

For activities to react to cancellation, periodically `await activity.heartbeat()` — when the runtime service has a cancellation request for an activity that's currently leased, the heartbeat call surfaces it as a `CancelledFailure`:

```python
from postgrip.agent import activity, CancelledFailure

@activity.defn
async def long_running(items: list) -> int:
    count = 0
    for item in items:
        try:
            await activity.heartbeat({"processed": count})
        except CancelledFailure:
            # Clean up partial work, then propagate.
            raise
        count += await process(item)
    return count
```

## Losing a task's lease

The Agent renews each task's lease while it runs. When PostGrip answers a renewal, or an activity's `heartbeat()`, with a `409` saying the task is cancelled, terminal or no longer leased to this Agent, the Agent no longer owns the task. It stops renewing, cancels the task's asyncio task (an activity or workflow sees `asyncio.CancelledError` at its next `await`), and reports nothing for it: no completion, failure, block, event or new command. A later `activity.heartbeat()` raises `CancelledFailure` without a request, and activity output (`stdout`, `stderr`, milestones) is dropped. A heartbeat from a background asyncio task that learns of the loss cancels the activity's main work too. Code that catches the cancellation still cannot report or schedule commands for that task. Other renewal failures, such as a dropped connection, do not stop the task; PostGrip lets the current owner keep mutating an expired lease until the task is leased again. Synchronous activity code runs on the event loop and cannot be interrupted, and a request already in flight is still sent; PostGrip refuses it.

## ContinueAsNew

Long-running workflows accumulate history. Eventually that history gets big enough to slow down replay. The fix is `workflow.continue_as_new`: schedule a new run with a fresh history, then end the current run.

```python
@workflow.run
async def run(self, counter: int = 0) -> int:
    for _ in range(1000):
        # ... do work, schedule activities, etc.
        counter += 1
    if counter < 1_000_000:
        workflow.continue_as_new(counter)  # raises ContinueAsNewCommand
    return counter
```

`workflow.continue_as_new(...)` raises a sentinel exception that the agent translates to a runtime-service ContinueAsNewResult on completion. Don't catch it — let it propagate out. The agent enqueues the successor, then completes the current task with a reference to it. These are two requests, not an atomic transaction: the successor can start before the old completion is persisted, and a failed request leaves the old task for lease expiry and redelivery. The successor is sent with an `Idempotency-Key` of `continue-` and the SHA-256 hex digest of the current task ID; an omitted workflow ID uses that same value, so a redelivery or retry resends an identical request and the server answers the first successor. The server keeps a key for 24 hours and scopes it to the sending Agent credential and its namespace/queue allowlists. Outside that scope, such as a redelivery to a runtime with another Agent identity, the server's workflow-ID reuse check answers `409 CONFLICT` for the derived successor ID while its run exists, and the agent adopts that run as the successor. An explicit successor workflow ID is never adopted: that conflict leaves the current task for redelivery. Under the default reuse policy a successor that already failed can be started again.

## What happens on agent crash

If the agent crashes mid-task, the runtime service notices via heartbeat-loss and redelivers the task to another agent. Replay does the rest: the new agent runs your body from the top, sees the same history, and continues from where the previous agent left off.

This is why workflow bodies must be idempotent under re-invocation. If your body has a side effect outside of `execute_activity` (e.g. directly hitting a database from the workflow body), it will run again on every redelivery — and trip the sandbox if it's a forbidden API.
