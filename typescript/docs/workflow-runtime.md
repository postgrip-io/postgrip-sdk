# Workflow runtime

The PostGrip workflow runtime is *durable*: a workflow body can run for hours or days, survive agent restarts, recover from failed activities with retries, and react to signals delivered while it was paused. This page explains how that works in the TypeScript SDK so you can write workflows that behave correctly under all of those conditions.

## The replay model

Every time the runtime service hands a workflow task to an agent, the agent:

1. Fetches the **full durable history** of the workflow from the runtime service. The fetch stays within the connection's [history limits](https://github.com/postgrip-io/postgrip-sdk/blob/main/docs/configuration.md#agent-history-pagination); a history past them fails the run with the non-retryable `WorkflowHistoryLimitExceeded` failure, so continue as new before reaching them.
2. Builds an in-memory cursor over that history.
3. Constructs a fresh workflow runtime context and **calls your workflow function from the top**, passing it the workflow args.
4. Awaits inside the function that touch workflow APIs (`sleep`, calls on `proxyActivities` proxies, `executeChild`, `condition`, signal handler awaits) consult the replay cursor before scheduling anything new.

The cursor walks the recorded commands in history order. What happens at each call:

| Replay state for this command                                    | What happens                                                          |
|:-----------------------------------------------------------------|:----------------------------------------------------------------------|
| History records this exact command, completed                    | The persisted result is decoded and the awaited promise resolves with it. |
| History records this exact command, still in flight              | The promise stays pending; the agent reports the task as blocked and waits for redelivery. |
| History exhausted past this point                                | The agent enqueues a fresh command and the promise stays pending.     |
| History records a *different* command at this position           | A non-retryable `ApplicationFailure` tagged `WorkflowDeterminismViolation` is thrown. |

Commands must be issued in the order history recorded them, across all kinds:
a timer issued where history recorded an activity is a determinism violation,
and so is a command whose kind has no recorded events left while another kind
still does. A mismatched command leaves the recorded event unconsumed. A
determinism violation is sticky: the workflow task, or the query or update
task replaying it, fails with it even if your code catches the error and then
returns, suspends, continues as new or throws something else. Commands issued
concurrently, for example with `Promise.all`, are scheduled one at a time in
call order, so history records them in the order replay consumes them. If one
fails to enqueue, the commands issued after it are not enqueued either. The
agent reports the workflow task's outcome only after every command it started
has finished enqueueing.

A workflow that completes or continues as new must have replayed every command
it recorded: a recorded command left over is a `WorkflowDeterminismViolation`,
as is a query replay that returns with one left over. Commands an update
handler issued belong to that update, not to the workflow body; the agent
reads each one's owner from its command task before replay.

When the function's outermost promise stays pending past its scheduled commands, the agent calls `BlockTask` on the runtime service. The workflow task moves to the **blocked** state — *not* failed. The runtime service redelivers the task whenever a dependency resolves (an activity completes, a timer fires, a signal arrives), at which point the agent re-runs your function from the top with fuller history.

!!! warning "Workflow functions must be deterministic"
    Because the function re-runs on every redelivery, anything that varies between runs — calling `Date.now()`, generating wall-clock-driven random IDs, iterating an object with non-stable key order to schedule commands — eventually produces a `WorkflowDeterminismViolation`. Use `workflowInfo()`'s `now` for time, deterministic IDs, and stable iteration order (e.g. sorted keys) when looping.

## Workflow time

`workflowInfo().now` returns logical time derived from durable history, not
wall time, as a new `Date` on each `workflowInfo()` call. It starts at the
workflow's `WorkflowExecutionStarted` event (or, when history has none, the
workflow task's `created_at`) and moves forward, never back, to the recorded
time of each command the replay consumes, each fired timer the workflow
resolves, each update boundary applied and the cancellation request once
observed. An update recorded before a timer's fire applies first, at its own
time; while such an update is still pending, replay stops at it instead of
resolving the timer. Values are UTC with millisecond precision, so every replay
of the same history observes the same time at the same point and takes the
same time-dependent branch, as in Go and Python. Activity and child outcomes and
signals do not move it: after them it still shows the latest consumed event.
Without any recorded start time
it is `0001-01-01T00:00:00.000Z`. A new timer's deadline is scheduled from wall
time. Workflows that need the current wall time call an activity.

## The sandbox

`validateWorkflowSandbox(workflowFn)` is exported and walks the workflow body's source for nondeterministic API patterns:

- `Math.random()`
- `Date.now()` / `new Date()` / `Date()`
- `setTimeout` / `setInterval`
- `crypto.randomUUID()`

If your workflow uses any of these directly, the validator throws `ApplicationFailure` with a message pointing at the offending API. Run it once during agent startup or as part of your workflow registration code:

```ts
import { validateWorkflowSandbox } from '@postgrip/sdk/agent';

const workflows = { greetingWorkflow };
for (const wf of Object.values(workflows)) {
  validateWorkflowSandbox(wf);
}
```

| Don't use         | Use instead                              |
|:------------------|:-----------------------------------------|
| `Date.now()` / `new Date()` | `workflowInfo().now` (see [Workflow time](#workflow-time)) |
| `setTimeout(_, n)` | `await sleep(n)`                        |
| `Math.random()`   | An activity, or a deterministic seed     |
| `crypto.randomUUID()` | A deterministic ID, or an activity   |

The sandbox is a static check — it can't catch dynamically-imported nondeterministic code (e.g. a helper module that calls `Date.now()` internally). Treat it as a guard rail, not a guarantee. If you need randomness or wall-clock time, do it inside an activity where it's allowed.

## Activities

Activities are the right place for non-deterministic work: HTTP calls, database queries, anything that touches the outside world or wall-clock state.

```ts
import { proxyActivities } from '@postgrip/sdk/agent';

const activities = {
  async fetchUser(id: unknown): Promise<{ name: string }> {
    if (typeof id !== 'string') throw new TypeError('id must be a string');
    const resp = await fetch(`https://api.example.com/users/${id}`);
    return resp.json();
  },
};

const { fetchUser } = proxyActivities<typeof activities>({
  startToCloseTimeoutMs: 30_000,
  retry: { maximumAttempts: 5 },
});

export async function myWorkflow(userId: unknown): Promise<string> {
  const user = await fetchUser(userId);
  return user.name;
}
```

The runtime service handles retries based on the proxy's `retry` option. From the workflow's perspective, the activity call either eventually returns its result or throws the failure that exhausted retries.

`startToCloseTimeoutMs` becomes the activity task's lease timeout, rounded up to whole seconds. While it runs any leased task, the Agent renews the lease every third of its timeout, with the interval kept between 500 ms and 2,147,483,647 ms (the platform timer limit); a task without a positive lease is renewed every 10 seconds. An activity that runs past its whole lease timeout fails with a `TimeoutFailure`, however long that timeout is.

If an activity throws an `new ApplicationFailure("permanent failure", { nonRetryable: true })`, the runtime skips retries. Use that pattern for permanent errors (validation, "not found", etc.).

### Published error text

When an activity, workflow, query or update throws, the agent publishes the error's message as the `failed` task event message, the task's fail reason, the failure message and, for cancellation, the result message; a block reason is published as well. It first sanitizes that text: control characters become spaces, recognized credentials (`Bearer`/`Basic` credentials, `token=`/`password:`-style values, private key blocks and PostGrip tokens) become `[REDACTED]`, and the text is cut to 2048 code points ending in `... [truncated]`. The thrown error, the failure type and its details are unchanged. The [sanitization design](https://github.com/postgrip-io/postgrip-sdk/blob/main/docs/design/task-error-sanitization-20261201.md) owns the exact rules, which every SDK language shares. It is not a secret scanner: keep other secrets out of error messages.

## Timers

`sleep(ms)` is **not** `setTimeout`. It enqueues a durable timer task with the runtime service:

```ts
import { sleep } from '@postgrip/sdk/agent';

await sleep(600_000); // ten minutes
```

The first time your workflow reaches the line, the timer is enqueued and the awaited promise stays pending. When the timer fires, the runtime service redelivers, your function re-runs, and on the second pass `sleep` sees the recorded timer in history and returns immediately.

## Child workflows

`executeChild` schedules a separate workflow execution and waits for its result:

```ts
import { executeChild } from '@postgrip/sdk/agent';

export async function parentWorkflow(): Promise<string> {
  const child = await executeChild(childWorkflow, {
    workflowId: 'child-id',
    args: ['hello'],
  });
  return child;
}
```

Same suspension semantics as activity calls; the child runs its own replay loop.

## Signals, queries, and updates

Signals are inputs sent into a running workflow from outside. Queries are read-only state reads. Updates are synchronous-from-the-caller's-perspective handlers that may trigger commands. All three follow the same pattern: a top-level definition declares the name, then `setHandler` wires it to a function inside the workflow body.

```ts
import { defineSignal, defineQuery, defineUpdate, setHandler, condition } from '@postgrip/sdk/agent';

// Declare names at module scope so client and worker can reference them.
export const onMessage = defineSignal<[message: string]>('on_message');
export const status = defineQuery<{ received: number }>('status');
export const replaceMessages = defineUpdate<number, [messages: string[]]>('replace_messages');

export async function chatWorkflow(): Promise<string[]> {
  const messages: string[] = [];

  setHandler(onMessage, (msg: string) => {
    messages.push(msg);
  });

  setHandler(status, () => ({ received: messages.length }));

  setHandler(replaceMessages, (msgs: string[]) => {
    messages.length = 0;
    messages.push(...msgs);
    return messages.length;
  });

  await condition(() => messages.length >= 3);
  return messages;
}
```

`condition(predicate, timeoutMs?)` is the durable equivalent of polling: it suspends until the predicate is true, with the runtime service redelivering the task on every relevant history event.

On replay, each completed update runs its handler with its recorded arguments at
its position in history: after the commands recorded before it have replayed,
and before any command recorded after it. Registering a handler applies the
updates replay has already reached, as do each replayed command and each
`condition` check, so a handler registered at the top of the workflow sees the
updates recorded before the first command. A failed update is skipped. Before
the next command, an update that is still pending blocks the workflow task until
it finishes, and a completed update whose handler is not registered by then is
a `WorkflowDeterminismViolation`. A replayed handler is called the way it was
first called: an `async` handler runs up to its first `await` and is not
awaited. A recorded cancellation is observed only after the updates recorded
before it have applied.

From the client side, signals / queries / updates are sent through the workflow handle:

```ts
await handle.signal('on_message', 'hello');
const state = await handle.query('status');
const count = await handle.executeUpdate('replace_messages', ['a', 'b']);
```

## Cancellation

Cancellation is observed at the executing workflow's command position in durable
history. Commands recorded before the first cancellation request are matched in
order; after the last such command is consumed, it raises `CancelledFailure`
instead of returning a result or suspending. This includes a timer whose firing
is already recorded. A request before any command raises before scheduling it.
`sleep`, proxy-activity calls, `executeChild` and waiting `condition` calls use
this rule; `cancellationRequested()` reports the same positional visibility.

For cancellation cleanup, guard the `finally` block and explicitly shield its
activity from cancellation:

```ts
try {
  await sleep(86_400_000);
} finally {
  if (cancellationRequested()) {
    await CancellationScope.nonCancellable(() => auditCancellation());
  }
}
```

Import these workflow helpers from `@postgrip/sdk/agent` and register
`auditCancellation` as an activity. Cleanup may suspend and replay on another
Agent. When it finishes, the original cancellation propagates. Ordinary
suspension also unwinds `finally`, so keep the guard; unconditional cleanup can
run while a workflow is merely waiting. If concurrent commands suspend and observe cancellation together, cancellation
wins after their commands are drained, while pending shielded cleanup still
blocks. A scope applies to the branch that enters it and to branches started
inside it; concurrent `Promise.all` siblings started outside it keep their own
scope. Non-cancellable scope suppresses cancellation, not determinism validation. Activities still require idempotency
under at-least-once delivery. Query replay remains read-only and stops at the
cancellation boundary; it does not execute cleanup.

To cancel from the client side: `await handle.cancel('reason')`.

For activities to react to cancellation, periodically `await heartbeat()` — when the runtime service has a cancellation request for an activity that's currently leased, the heartbeat throws `CancelledFailure`:

```ts
import { heartbeat, CancelledFailure } from '@postgrip/sdk/agent';

async function longRunning(items: unknown[]): Promise<number> {
  let count = 0;
  for (const item of items) {
    try {
      await heartbeat({ processed: count });
    } catch (e) {
      if (e instanceof CancelledFailure) {
        // Clean up partial work, then propagate.
        throw e;
      }
      throw e;
    }
    count += await process(item);
  }
  return count;
}
```

## Losing a task's lease

The Agent renews each task's lease while it runs. When PostGrip answers a renewal, or an activity's `heartbeat()`, with a `409` saying the task is cancelled, terminal or no longer leased to this Agent, the Agent no longer owns the task. It stops renewing, aborts `activityInfo().cancellationSignal`, and reports nothing for the task: no completion, failure, block, event or new command. A later `heartbeat()` throws `CancelledFailure` without a request, activity output (`stdout`, `stderr`, milestones) is dropped, and a workflow's next command or event throws inside the workflow. JavaScript cannot interrupt running code, so the Agent waits for the activity or workflow to return or throw, or, for an activity with a lease timeout, until that timeout; pass the signal to `fetch` and other abortable calls, or check it between steps. Other renewal failures, such as a dropped connection, do not stop the task; PostGrip lets the current owner keep mutating an expired lease until the task is leased again. A request already in flight is still sent; PostGrip refuses it.

## ContinueAsNew

Long-running workflows accumulate history. Eventually that history gets big enough to slow down replay. The fix is `continueAsNew`: schedule a new run with a fresh history, then end the current run.

```ts
import { continueAsNew } from '@postgrip/sdk/agent';

export async function longRunner(counter = 0): Promise<number> {
  for (let i = 0; i < 1000; i++) {
    // ... do work, schedule activities, etc.
    counter++;
  }
  if (counter < 1_000_000) {
    continueAsNew('longRunner', { args: [counter] }); // throws ContinueAsNewCommand
  }
  return counter;
}
```

`continueAsNew(...)` throws a `ContinueAsNewCommand` exception that the agent catches and translates into a runtime-service `ContinueAsNewResult`. Don't `try/catch` it — let it propagate out. The agent enqueues the successor, then completes the current task with a reference to it. These are two requests, not an atomic transaction: the successor can start before the old completion is persisted, and a failed request leaves the old task for lease expiry and redelivery. The successor is sent with an `Idempotency-Key` of `continue-` and the SHA-256 hex digest of the current task ID; an omitted workflow ID uses that same value, so a redelivery or retry resends an identical request and the server answers the first successor. The server keeps a key for 24 hours and scopes it to the sending Agent credential and its namespace/queue allowlists. Outside that scope, such as a redelivery to a runtime with another Agent identity, the server's workflow-ID reuse check answers `409 CONFLICT` for the derived successor ID while its run exists, and the agent adopts that run as the successor. An explicit successor workflow ID is never adopted: that conflict leaves the current task for redelivery. Under the default reuse policy a successor that already failed can be started again.

## What happens on agent crash

If the agent crashes mid-task, the runtime service notices via heartbeat-loss and redelivers the task to another agent. Replay does the rest: the new agent calls your workflow function from the top, sees the same history, and continues from where the previous agent left off.

This is why workflow functions must be idempotent under re-invocation. If your function has a side effect outside of activity calls (e.g. directly hitting a database from the workflow body), it will run again on every redelivery — and trip the sandbox if it's a forbidden API.
