# Approved-field error logging in TypeScript examples

Implements SDK issue #162. Status: implemented.

## Problem and scope

The runnable TypeScript examples (`typescript/example/greeting.ts` and
`longrun.ts`) ended with `main().catch((err) => console.error(err))`. Bun and
Node print an error object with `util.inspect`, which includes every
enumerable own property. `AgentAPIError` exposes the decoded envelope
`details` and the raw `responseBody` as enumerable properties. Both are
untrusted server content that [authentication](../authentication.md) requires
callers to redact before logging. A rejected request therefore wrote the full
response body and details to the example's stderr.

The Go and Python examples do not have this defect. Go's examples format
errors with `%v`, which calls `failure.SDKError.Error()`; that text holds only
the method, route, status and cause, never `ResponseBody`, `Code`, `RequestID`
or `Details`. Python's examples let exceptions propagate to the traceback,
which prints `str(exc)`; `AgentAPIError.__str__` and `__repr__` hold only the
method, route and status. This slice changes only the TypeScript examples. It
does not change SDK error types, public exports, wire contracts or other
languages.

## Invariant

An example never logs an error object directly. Its top-level failure output
contains only approved fields: the error `name` and `message`, plus `status`,
`code`, `method`, `route` and `requestId` when present. `responseBody`,
`details`, `retryAfterMs`, the `cause` chain and any other property are never
printed. A thrown non-`Error` value is reported by its type only.

`message` is approved because `AgentAPIError` builds it from the method, route
and status, not from the envelope. `code` and `requestId` are short envelope
identifiers needed to correlate a failure with support.

## Chosen behavior

`typescript/example/errors.ts` owns the formatter (`describeExampleError`) and
the top-level handler (`exitWithExampleError`), which prints the formatted
text and exits with status 1. Every runnable example uses
`main().catch(exitWithExampleError)`. The helper lives with the examples, not
in the published package: it is example presentation policy, and SDK callers
choose their own logging.

## Tests

`typescript/test/example/error-logging.test.ts`:

- Unit cases: an `AgentAPIError` whose envelope message, details and body hold
  marker secrets formats to exactly the approved fields; an ordinary error's
  cause and extra properties are dropped; a thrown object is not stringified.
- End-to-end: every example with a top-level `main().catch(` handler is run in
  a `bun` subprocess with a preload that answers every request with a 400
  envelope holding marker secrets. The test asserts exit status 1, that the
  approved fields are printed, and that no marker appears on stdout or stderr.
  Against the previous `console.error(err)` handler both examples fail this
  test, printing `responseBody` and `details`.

The subprocess imports `@postgrip/sdk/agent` from `dist/`, so the test requires
`bun run build` first, as the CI job and validation guide already do; it fails
with that instruction rather than skipping.

## Evidence limits

The test exercises the examples' submit path with a stubbed `fetch`. No live
managed runtime was run. The runtime path inside a host-launched container uses
the same handler.
