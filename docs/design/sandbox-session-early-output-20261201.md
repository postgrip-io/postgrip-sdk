# Sandbox session early output

Implements SDK issue #181. Status: implemented in TypeScript; Go and Python
need no change. Local regression tests are the evidence; no live run.

## Problem and scope

The TypeScript `SandboxSession` registered its WebSocket `message` listener
only inside `onData`. `SandboxClient.exec` calls `onData` after
`openSession` resolves, and `openSession` resolves after the socket opens. A
message dispatched before that listener existed had no listener and was lost.

The loss is deterministic with the Node `ws` client, the default transport.
When relay frames arrive in the same TCP read as the HTTP 101 upgrade
response, `ws` dispatches them synchronously right after the `open` event,
before any promise continuation runs. Every `await` between `open` and
`onData` therefore runs too late. A loopback relay that writes 10000 bytes in
4096-byte frames as soon as it accepts reproduced it on every run: `exec`
returned 1808 bytes. The 8192 missing bytes were the two frames in the
upgrade read, not an 8192-byte buffer. Bun's `ws` shim delivers the same
frames on a later task, so the race depends on the runtime. `openSession`
callers lost the same frames, and also everything that arrived while they
awaited anything else before calling `onData`.

Go and Python are not affected. Go's `Exec` and `SandboxStream.Read` read the
connection on demand through `websocket.NetConn`; Python's `read_all`
iterates the `websockets` sync connection, which queues messages from the
handshake on. Neither has a handler to register, so no message can arrive
before a reader exists. A Go regression test now covers output written before
stdin EOF; the Python CI install omits the `sandbox` extra, so Python relies on
the code trace.

## Invariant and chosen behavior

- A session observes every relay message from the moment its socket is
  created. `openSandboxSession` constructs the `SandboxSession`, which
  registers the one `message` listener, before awaiting `open`.
- Output received before the first `onData` handler is held in order and
  delivered to that handler synchronously when it registers, before later
  output. Each later handler receives output that arrives after it registers,
  as before.
- Held output is bounded at 64 MiB
  (`SANDBOX_SESSION_MAX_UNREAD_OUTPUT_BYTES`, internal to the session
  adapter). A message that would exceed it releases the held output and closes
  the socket; `exitCode` then resolves `undefined`, as for any transport close,
  even when the process's exit status was already in flight. Messages
  arriving while it closes are ignored and no handler receives output from
  that session. Dropping output instead would hand a later handler a stream
  with a silent gap. After the first handler registers nothing is held, so
  `openSession` callers keep owning the memory of what they stream.
- `exec` keeps its `maxOutputBytes` bound from
  [the exec output bound](sandbox-exec-output-bound-20261201.md): held output
  reaches its handler through the same limit check as live output.

## Per-language changes

| Area | Change |
| --- | --- |
| TypeScript adapter (`_sandbox_session.ts`) | Listener at construction, held output, unread bound, session built before `open`. |
| TypeScript client (`sandbox.ts`) | None; `exec` already registers its handler immediately. |
| Go | Regression test only. |
| Python | None. |

No OpenAPI contract, generated file, runtime wire type or public export
changes.

## Compatibility

`exec` and `openSession` callers now receive output they previously lost. A
session with more than 64 MiB of output and no `onData` handler now closes;
before, that output was dropped while the session stayed open.

## Tests

TypeScript drives `exec` and `openSession` through the loopback `ws` relay
starting output on connect; the `openSession` test reads only after the
command exits. Fake-socket tests cover ordering between held and live output,
per-handler delivery, the unread bound and the unknown exit status after
overflow. Against `main` all four fail; the
exec test returns 1808 of 10000 bytes. Go's
`TestExecKeepsOutputWrittenAsSoonAsTheRelayConnects` passes before and after.

## Evidence limits

There is no live run against a deployed relay; that needs a stage lease. The
TypeScript reproduction relies on loopback TCP coalescing the upgrade response
with the first frames, which it did on every local run; the fake-socket tests
do not depend on timing.
