# Idempotent continue-as-new successors

Implements SDK issue #168. Status: implemented in Go, TypeScript and Python;
local recorded-transport validation only. Extends
[Go workflow continuation](go-workflow-continuation-20261116.md), whose key
derivation every SDK now shares.

## Problem and scope

Continue-as-new is two requests from the managed runtime: enqueue the successor
workflow task, then complete the current workflow task with a reference to it.
The Agent orchestrator does not create the successor from the completion, so
the runtime owns convergence. A retry of the current task happens when the
completion request fails or is lost, when the runtime crashes between the two
requests and the task is redelivered after lease expiry, or when a transport
retry repeats the enqueue.

Go derived a stable key from the current task ID, sent it as the enqueue
`Idempotency-Key`, and used it as the default successor workflow ID. TypeScript
and Python sent no key and chose a random default successor workflow ID
(`<workflowId>-continue-<uuid>`) on every attempt, so each retry enqueued
another successor: a regression that fails a completion once and redelivers the
task observed two different successor requests and no key in both languages on
`origin/main`.

The server keeps an Agent idempotency key for 24 hours and scopes it by tenant,
the sending credential (for an Agent session, the Agent identity) and that
session's namespace/queue allowlists. A redelivery to a runtime with another
Agent identity therefore misses the key in every language. With a stable
successor workflow ID the server's `workflowIdReusePolicy` check then answers
`409 CONFLICT` while that run exists, so even Go left such a task unable to
complete, redelivered until it was cancelled.

The contract already supports the SDK side: `enqueueTask` declares
`x-postgrip-idempotency: optional` with an `Idempotency-Key` header and
documents `409 CONFLICT` for a `workflow:` task whose `workflowId` names an
existing run; `getWorkflow` returns that workflow's latest run with its
`task_id`. No wire field is added.

## Invariant

For one workflow task, every attempt to continue it as new with the default
successor workflow ID either creates the single successor or completes with the
successor an earlier attempt created. With an explicit workflow ID, retries
within the key's scope converge the same way.

## Decisions

- The key is `continue-` followed by the lowercase SHA-256 hex digest of the
  current workflow task ID, identical in Go, TypeScript and Python (73
  characters, within the contract's 128-character bound). The runtime
  orchestration that issues the two requests derives it.
- An omitted successor workflow ID is that key. An explicit workflow ID is
  kept; the send is still keyed by the task ID.
- Every other request field already derives from the replayed command and the
  current task, so a redelivery that replays to the same continue-as-new
  command sends an equivalent request. A workflow whose replay produces a
  different continuation is a determinism failure, not a new successor.
- Adoption: when the send for a derived successor ID fails with HTTP 409 and
  code `CONFLICT` (not `IDEMPOTENCY_CONFLICT` or `IDEMPOTENCY_IN_PROGRESS`), the
  runtime reads `getWorkflow(derivedId)`. If that run has the same ID, the
  successor's workflow type, the current namespace and a task ID, the runtime
  completes the current task with that task as the successor. The derived ID
  is a digest of this task's ID, so only a continuation of this task creates
  it. Otherwise, or for an explicit workflow ID, whose run the SDK cannot tie
  to this task, the original error stands.
- The completion still follows the enqueue. A failed request still leaves the
  current task leased for expiry and redelivery; the runtime neither fails nor
  completes it early.
- With a key, the Agent's opt-in transport retries (`EnableRetries` /
  `enableRetries` / `enable_retries`) also cover the successor send, as the
  contract permits.

## Web coordination and remaining limits

Two cases remain outside the SDK's reach. Under the default
`allow_duplicate_failed_only` policy, a derived successor whose run already
failed does not conflict, so a retry outside the key's scope starts it again.
An explicit successor workflow ID that conflicts outside the key's scope leaves
the current task redelivered until cancelled. Closing both needs a server-side
change owned by web's
[API contract guide](https://github.com/postgrip-io/postgrip-web/blob/main/docs/development/api-contracts.md),
for example scoping a continuation's dedupe to its source workflow task rather
than the sending Agent, or an atomic continue-as-new completion that creates
the successor. Until a canonical contract declares such behavior, the SDK
does not invent a wire field; current runtime guides state the limits.

## Ownership and compatibility

The Agent runtime orchestration (`go/agent/worker/continuation.go`,
`typescript/src/agent/agent.ts`, `python/src/postgrip/agent/agent.py`) owns the
derivation and adoption through existing connection operations. No generated
file, contract mirror, public export or signing change. Observable changes:
TypeScript and Python default successor workflow IDs change from
`<workflowId>-continue-<uuid>` to `continue-<sha256(taskId)>`, matching Go;
code that parsed the old random form relied on an undocumented value. A
conflicting derived successor is now adopted instead of leaving the task
unable to complete.

## Validation

Regressions drive real Agent dispatch of a workflow that continues as new. In
TypeScript and Python: the default send carries the derived key and uses it as
the successor workflow ID; an explicit workflow ID is kept while the send is
still keyed by task ID; and a completion that fails once followed by
redelivery resends an identical request and key, then completes. In all three
languages: a `409 CONFLICT` for the derived ID adopts the existing run's task
and completes with it, while a run of another type, an idempotency conflict or
an explicit ID is not adopted and the task is not completed. Go's existing
redelivery test pins the shared key derivation. Run all language suites and
the repository contract/layout/docs checks.

Evidence limits: recorded/fixture transports only. Server deduplication of a
repeated key and the reuse-policy conflict are the server's documented
contract and are not re-proved here; no live stage run was made.
