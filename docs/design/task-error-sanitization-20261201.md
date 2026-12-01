# Task error text sanitization

Implements SDK issue #159. Status: implemented in Go, TypeScript and Python;
local evidence only.

## Problem and scope

When a handler fails, each managed runtime publishes its error text to PostGrip,
where operators read it in task events, task errors and workflow results. Every
language published that text raw. A handler that wraps an HTTP failure, for
example `Error("call failed: Authorization: Bearer …, body=" + responseBody)`,
published the credential and server response, and a multi-megabyte or
multi-line message was published verbatim. No path sanitized; the languages
agreed only in that. SDK HTTP errors themselves already exclude response bodies
from their text ([Go](go-agent-http-error-bodies.md), and TypeScript and
Python `AgentAPIError`), so the leak comes from text that handlers build.
No path publishes a stack trace or cause chain beyond the error's own text: Go
`err.Error()`, TypeScript `err.message` and Python `str(exc)`.

This slice covers the text the Agent runtime publishes for a task error: the
fail reason (`FailTaskRequest.error`), the failure record's message
(`TaskResult.failure.message`), the result message where a language sets it,
the `failed` task event message, and the block reason. It does not change
contracts, generated code, which events each language emits, `failure.type`,
`failure.details` (structured data the handler chose to attach), events a
handler emits itself, local logs, or public error types such as Go
`failure.ToInfo`, which stays unsanitized.

## Invariant

Every path that publishes task error text passes it through one sanitizer per
language. The sanitizers apply identical rules and build a byte-identical
redaction pattern, both proved by shared vectors.

## Rules

`MAX` is 2048 Unicode code points and the truncation marker is
`... [truncated]`.

1. Read the text as code points, replacing an invalid unit with U+FFFD: an
   invalid UTF-8 byte in Go, a lone surrogate in TypeScript, and a surrogate
   code point in Python. Keep at most `MAX` code points; more means truncated.
   Later steps then cost at most `MAX` code points of work.
2. Replace each control character (U+0000–U+001F, U+007F–U+009F) with a space,
   so the text is one line and cannot forge log or event lines.
3. Redact in one leftmost-first pass with these alternatives, so no rule reads
   another's output:
   - a PEM private key block (`-----BEGIN … PRIVATE KEY-----` through its END
     line, or to the end of the text when the END line is missing) becomes
     `[REDACTED]`;
   - a key containing `token`, `secret`, `passwd`, `password`, `api key`
     (`apikey`, `api_key`, `api-key`), `credential`, `authorization` or
     `cookie`, followed by optional quote, `:` or `=` and its value, keeps the
     key and separator and redacts the value. A value is a quoted string (with
     backslash escapes), a PEM block, `Bearer`/`Basic` and its credential, or
     an unquoted run without spaces, quotes, `` ` ``, `,`, `;`, `&`, `<`, `>`,
     brackets, braces or parentheses. A quoted value keeps its quotes;
   - `Bearer` or `Basic` at a word boundary, followed by spaces and an RFC 6750
     credential, keeps the scheme and redacts the credential;
   - a PostGrip credential (`pgt_`, `pgss_` or `pgsvc_` and its characters)
     becomes `[REDACTED]`.

   Keyword and scheme matching is ASCII case-insensitive, written as explicit
   character classes, and `\b` is an ASCII word boundary in every language.
4. If truncated, or redaction grew the text past `MAX`, keep the first
   `MAX - 15` code points and append the marker. The result never exceeds
   `MAX` code points.

Truncating before redaction is safe because every rule's secret follows its
marker: a cut prefix either still matches or contains none of the secret. A
value beginning with a bracket (a JSON array) is not redacted, which keeps
already-redacted text stable. The rules are a bounded, deterministic filter for
common credential shapes, not a secret scanner; application-specific secrets in
free text still need handler review. They redact some harmless text, such as
`token: expired`.

## Language changes

| Language | Sanitizer (model) | Publish paths |
| --- | --- | --- |
| Go | `go/agent/internal/taskerror.Sanitize` | `worker.failureReport` for every `FailTask` reason and failure message; `worker.blockTask` for every block reason (history failure, suspension, update suspension). |
| TypeScript | `src/agent/_task_error.ts` `sanitizeTaskErrorText`, `taskFailureReport` | Workflow, query/update and activity `failed` events, `failTask` reasons, failure messages and the cancellation result message; the workflow block reason. |
| Python | `postgrip/agent/_task_error.py` `sanitize_task_error_text`, `task_failure_report` | Workflow and activity `failed` events; `Agent._fail_task` (every fail path, including unsupported task types) for the reason, result message and failure message; `Agent._block_task` for every block reason. |

The sanitizers are pure models: they import only the standard library and,
in TypeScript and Python, the plane's error classes to classify the failure
record. Runtime orchestration calls them at the publish boundary.
`failure_info` remains importable from `postgrip.agent.agent`.

## Compatibility

Published error text changes only when it contained control characters, a
recognized credential or more than 2048 code points. Retry decisions, failure
types, details and task states are unchanged. Workflow code that reads an
activity or child failure message receives the sanitized text PostGrip stored.

## Validation

`test/fixtures/task-error-sanitization/vectors.json` holds the redaction pattern
and vectors for each rule, including a bearer credential, an embedded response
body, an oversized message, code point counting with non-BMP characters, the
exact bound, redaction growth and stability on already-sanitized text. Each
language checks its pattern and every vector against it, checks that huge
input is cheap, and, through its Agent runtime, asserts sanitized reasons,
failure messages, result messages and failed events on the activity, workflow,
query and update paths for plain and application failures, cancellation, an
oversized message and a block reason. Those runtime tests fail on the prior
code.

## Evidence limits

Tests use recorded or fake connections; no stage or production run was made.
The server may apply its own limits to stored text; this design does not rely
on them.
