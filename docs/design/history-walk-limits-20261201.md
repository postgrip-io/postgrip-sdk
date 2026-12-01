# Bounded automatic history walks

Implements SDK issue #167. Status: implemented in Go, TypeScript and Python;
local recorded-transport validation only.

## Problem and scope

Every SDK follows Agent history cursor chains automatically: the workflow
runtime's replay fetch (`GetWorkflowHistory` / `getWorkflowHistory` /
`get_workflow_history`), the task-event convenience methods and their
incremental walk/iterate forms. The shared walker in each language rejected an
empty or repeated next cursor, but nothing bounded how many pages it requested
or how many events it accepted. A server, proxy or fixture that keeps returning
fresh cursors made one replay fetch loop forever, accumulating every event in
memory; a reproduction against `origin/main` was still paging after 200,000
pages in Python and TypeScript, and the Go walker has the same loop.
The workflow runtime then never reached the workflow body, and in Go a
transport-like failure here blocks the task, so a redelivery repeats the walk.

Each response stays individually bounded (40 MiB in every Agent transport;
the server keeps a page below 36 MiB). The server bounds a page, not a run's
history, so the client must bound its own aggregate consumption.

This slice bounds the shared walker and translates the bound into a documented
runtime failure. It does not change the HTTP contract, page sizes, the single
page APIs, Go's `WatchEvents` polling cadence, or the existing handling of other
history-fetch failures (Go blocks the task, TypeScript and Python fail it).

## Invariant

One automatic walk of a task-event or workflow-history cursor chain requests at
most `maxPages` pages and accepts at most `maxEvents` items, and still rejects
an empty or repeated next cursor. Exceeding a bound returns a typed error before
any item past it is returned or visited.

## Decisions

- Limits live on the Agent connection, because the connection owns the walker
  and the managed runtime receives a connection. Go:
  `ConnectionOptions.HistoryLimits{MaxEvents, MaxPages}`; TypeScript:
  `ConnectionOptions.historyLimits{maxEvents, maxPages}`; Python:
  `Connection(history_limits={"max_events": ..., "max_pages": ...})`
  (`HistoryLimits` TypedDict, also in `ConnectionOptions`).
- Defaults are 100,000 events and 1,000 pages in every language. With the
  SDK's requested page size of 500, a 100,000-event history normally takes 200
  pages; the page bound leaves room for byte-limited server pages while ending
  a chain of empty pages. An omitted field uses its default. Go treats zero as
  the default and rejects a negative value in `NewConnection`; TypeScript
  rejects anything but a positive safe integer with `TypeError`; Python rejects
  anything but a positive `int` (and unknown keys) with `ValueError`.
- The page bound is checked before requesting the next page, so a chain of
  exactly `maxPages` pages succeeds and a request past it is never sent. The
  event bound is checked when a page arrives, before any of its items are
  returned or visited, so a history of exactly `maxEvents` items succeeds.
- The typed error is Go `*client.HistoryLimitError` (matching
  `client.ErrHistoryLimitExceeded` with `errors.Is`), TypeScript
  `HistoryLimitError` (an `Error`) and Python `HistoryLimitError` (a
  `RuntimeError`, like the walker's other cursor-chain errors, so existing
  handlers still match). The TypeScript and Python classes are defined in the
  pure walker module, which must not import the transport-backed error module,
  and are re-exported from `errors` and the Agent package. Each carries `Limit`/`limit`
  (`"events"` or `"pages"`) and `Maximum`/`maximum`. The message names only the
  bound, never server content. Empty and repeated cursors keep their existing
  errors and text.
- The bound applies to every automatic walk (convenience collection and
  incremental walk/iterate) because they share one walker; a caller who needs
  more raises the limit or reads single pages with explicit cursors.
- The workflow runtime translates the typed error, for workflow tasks and for
  query/update replays, into the non-retryable application failure
  `WorkflowHistoryLimitExceeded` with details `[limit, maximum]`. History only
  grows, so a redelivery or retry cannot succeed; Go therefore fails the run
  instead of taking its block-for-redelivery path. The failure message tells
  the author to continue as new before the bound or raise the connection limit.
- Go `TaskClient.WatchEvents` stops (closes its channel) on the typed error
  instead of re-walking the same oversized log every 500 ms. TypeScript and
  Python watchers already propagate walker errors.

## Ownership and compatibility

The walker remains a runtime adapter helper beside each connection
(`go/agent/client/history.go`, `typescript/src/agent/_history.ts`,
`python/src/postgrip/agent/_history.py`); the error types live in those
walker modules; TypeScript and Python re-export them from their Agent error
modules. The Agent runtime orchestration owns the failure translation. No generated file, contract mirror or wire type changes.

New public names: Go `HistoryLimits`, `HistoryLimitError`,
`ErrHistoryLimitExceeded`, `HistoryLimitEvents`, `HistoryLimitPages`,
`DefaultHistoryMaxEvents`, `DefaultHistoryMaxPages` and the
`ConnectionOptions.HistoryLimits` field; TypeScript `HistoryLimitError`, the
`HistoryLimits` type and `ConnectionOptions.historyLimits`; Python
`HistoryLimitError`, `HistoryLimits` and the `history_limits` keyword.

Observable change: a walk that previously ran past 100,000 events or 1,000
pages now raises the typed error, and a workflow run whose history exceeds the
limit fails with `WorkflowHistoryLimitExceeded` instead of replaying. Such a
workflow should continue as new earlier; raising the limit restores the old
reach for a deliberate caller.

## Validation

Each language has focused regressions against a fixture whose cursor chain
never ends: the page bound stops after exactly `maxPages` requests; the event
bound stops before the page that would exceed it and before visiting it; a
chain exactly at both limits succeeds; a repeated cursor is still rejected;
invalid limits are rejected; and real runtime dispatch of a workflow task over
an endless history fails it with non-retryable `WorkflowHistoryLimitExceeded`
without running the body or blocking the task. Run the affected language
suites, package layout, public surface and documentation checks.

Evidence limits: recorded/fixture transports only. No live stage run was made;
the deployed server is not expected to emit an endless chain, so live evidence
would only show the default limits do not affect ordinary histories.
