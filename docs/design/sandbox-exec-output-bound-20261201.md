# Sandbox exec output bound

Implements SDK issue #163. Status: implemented in TypeScript and Python; Go
needs no change. Local regression tests are the evidence; no live run.

## Problem and scope

The TypeScript `SandboxClient.exec` and Python `SandboxClient.exec`
convenience methods collect a command's interleaved stdout and stderr in memory
and return them once the session closes. Neither bounded that collection. A
command that writes without end (`yes`, a runaway log, a large `tar`) grew the
client buffer until the process ran out of memory, and the session stayed open
the whole time. Reproduced on `main` with a loopback relay sending 96 MiB: both
SDKs returned all 100663296 bytes and kept the session open until the relay
closed it.

Each relay message was also buffered whole before the SDK saw it. Python
passed `max_size=None` to `websockets`, which removes its message bound, and
the default TypeScript Node factory kept `ws`'s 100 MiB `maxPayload`. The
relay already reads each frame with `RelayMaxFrameBytes`
(`protocol.SandboxRelayMaxFrameBytes`, 1 MiB) and forwards it whole, in both
directions, so a larger message is outside the contract.

Go is not affected. `Exec` copies the stream into the caller's `io.Writer`
and keeps nothing. `websocket.NetConn` reads each message incrementally into
the caller's buffer, so lifting its read limit does not buffer a message, and
`ExitCode` drains into a fixed 32 KiB buffer. Streaming session APIs in every
language (`openSession`/`onData`, `open_session`/`read_all`,
`OpenSandboxSession`) hand chunks to the caller and are out of scope: the
caller owns that memory.

## Invariant and chosen behavior

- `exec` never holds more than its bound of output. The bound is
  configurable per call (`maxOutputBytes` in TypeScript, `max_output_bytes`
  in Python) and defaults to `SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES`, 64 MiB.
  It must be a non-negative integer and is validated before the session is
  created, so a bad value never starts a remote command or spends a
  single-use ticket.
- Output that exactly fills the bound is returned as before. The first chunk
  that would exceed it stops collection: the SDK drops the partial output,
  closes the session and raises the typed `SandboxOutputLimitError`, which
  extends each language's `PostGripAgentError` and carries the bound
  (`maxOutputBytes` / `max_output_bytes`). Its text names only the bound,
  never output content.
- An error, not a truncation marker, in both languages: a truncated
  `(exitCode, output)` pair would look like a complete run, and the exit status
  is unknown when the SDK hangs up first. Callers needing more output raise the
  bound or stream through the session API.
- The SDK does not wait for an exit status after the limit. TypeScript races
  the exit status against the limit and calls `SandboxSession.close()`;
  Python leaves the session's `with` block, which closes the socket. Messages
  that arrive while closing are ignored.
- Relay messages are held to the relay frame bound. Python passes
  `max_size=SANDBOX_RELAY_MAX_FRAME_BYTES`; the default TypeScript Node factory
  passes `maxPayload: SANDBOX_RELAY_MAX_FRAME_BYTES`. A larger message fails
  the WebSocket with close 1009, which `exec` reports as it does any transport
  close: no exit status (`undefined` / `None`). Custom TypeScript factories and
  browser `WebSocket` keep their own message limits; the cumulative bound still
  applies after each message.

## Per-language changes

| Area | Change |
| --- | --- |
| TypeScript model (`_sandbox_relay.ts`) | Default constant and pure bound validation. |
| TypeScript errors (`errors.ts`) | `SandboxOutputLimitError`. |
| TypeScript client (`sandbox.ts`) | `exec` enforces the bound and closes the session. |
| TypeScript adapter (`_sandbox_session.ts`) | Default Node `ws` factory sets `maxPayload`. |
| Python model (`_sandbox_models.py`) | Default constant and pure bound validation. |
| Python errors (`errors.py`) | `SandboxOutputLimitError`. |
| Python client (`sandbox.py`) | `exec` enforces the bound; leaving `with session` closes it. |
| Python adapter (`_sandbox_transport.py`) | `max_size` is the relay frame bound. |
| Go | None. |

Both packages export the constant and the error from their Agent entry points.
No OpenAPI contract, generated file or runtime wire type changes.

## Compatibility

`exec` calls returning more than 64 MiB now raise instead of returning. That
was the defect's memory exposure, and callers can pass a larger bound. A relay
message over 1 MiB already violated the relay contract and now fails the
session instead of being buffered.

## Tests

TypeScript tests drive `exec` through a loopback `ws` relay that writes until
the client hangs up. They assert the typed error, that the relay saw the
client close, the default bound, exact-fit success, rejection of invalid
bounds before session creation, and the Node message bound. Python tests drive
the real `SandboxSession.read_all` over a fake relay socket with the optional
`websockets` package stubbed, because the CI wheel install omits the
`sandbox` extra. They assert the same outcomes and the `max_size` passed to
`connect`. Against `main` the new tests fail: the endless relay times out in
TypeScript and exhausts a 3 GB address-space limit in Python.

## Evidence limits

There is no live run against a deployed relay; that needs a stage lease. The
Python tests stub `websockets` rather than running a real socket.
