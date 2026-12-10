# Abandon Service Configuration Operation

`POST /api/v1/services/configuration-operations/{operationId}/abandon` · `abandonServiceConfigurationOperation` · Service

> Contract bundle `cfcb390491b1e100c333fb7a755c2465806a27350d48612ccd183b9ba93bbfd3`
> Service contract `a6d465c547baf5789a303c65a7557885cb4ba6c86408f2c88b51add967e40b9b`

Ends a stuck delete without its Workers. Only a `failed` or `blocked` delete that removes a service's runtime from its Workers can be abandoned: a Service API `project-delete`, `environment-delete`, `volume-delete` or `target-delete`, or a console delete's Worker cleanup, `route-delete` or `runtime-delete`. Anything else, including a `domain-delete` or `variable-delete`, answers `409` `CONFIGURATION_OPERATION_NOT_ABANDONABLE` with `details.reason` (`not-a-delete`, `state`, or `stack-child` for an operation a configuration stack staged, which its stack retries) and `details.state`. `If-Match` is the operation's `etag`; a change after it was read answers `412` `PRECONDITION_FAILED`. No Worker is contacted. The operation becomes `abandoned` and is never run or retried again. The service is already gone from PostGrip; each Worker whose target did not succeed keeps what it still holds of it: the containers, the Compose file, the environment's variables and secrets, the domain routes, and the volumes with their data. The volumes a Service API delete was removing stop being tracked and are listed in `abandonedVolumes` with the Worker that holds each; a console Worker cleanup removes no volume, so its `abandonedVolumes` is empty. A repository credential the delete revoked keeps its own cleanup record, which PostGrip keeps retrying and the console shows on the GitHub account. To clean a Worker up, remove the containers and volumes on its host, or remove the Worker.

## Operation

| Field | Value |
| --- | --- |
| Plane | `service` |
| Resource tags | `Administration` |
| Operation class | `tenant-api` |
| Safety | `destructive` |
| Protocol | `http-json` |
| Credentials | `postgrip-token` |
| Required scopes | `[["services:admin"]]` |
| Idempotency | `required` |
| Retry | `bounded` |
| Pagination | `none` |

## Parameters

| Name | In | Required | Schema | Example | Description |
| --- | --- | --- | --- | --- | --- |
| `operationId` | path | yes | `string (uuid)` | `"11111111-1111-4111-8111-111111111111"` | — |
| `Idempotency-Key` | header | yes | `string` | `"recorded"` | — |
| `If-Match` | header | yes | `string` | `"string"` | — |

## Request body

This operation has no request body.

## Responses

| Status | Meaning | Content type | Schema |
| --- | --- | --- | --- |
| `200` | Successful response | `application/json` | `ServiceConfigurationOperationAbandonResponse` |
| `default` | Error | `application/json` | `ErrorResponse` |

Illustrative success body:

```json
{
  "abandonedVolumes": [
    {
      "volumeRef": "11111111-1111-4111-8111-111111111111",
      "workerId": "11111111-1111-4111-8111-111111111111"
    }
  ],
  "operation": {
    "attemptCount": 1,
    "createdAt": "2026-01-01T00:00:00Z",
    "etag": "string",
    "id": "11111111-1111-4111-8111-111111111111",
    "kind": "string",
    "receipt": {
      "auditRecorded": true,
      "replayed": true,
      "requestId": "string"
    },
    "resourceIds": [
      "11111111-1111-4111-8111-111111111111"
    ],
    "serviceRef": "string",
    "state": "pending",
    "targets": [
      {
        "state": "pending"
      }
    ],
    "updatedAt": "2026-01-01T00:00:00Z",
    "version": 1
  }
}
```

Errors use the stable JSON envelope `code`, `message`, `requestId`, and optional `details`.
The `requestId` is safe to include in support and audit workflows; never log the bearer token.

## Behavior and lifecycle

Uses the contract-defined POST /api/v1/services/configuration-operations/{operationId}/abandon behavior.

- Idempotency: required.
- Use isolated fixtures and clean up recorded resource identifiers.

## cURL

Requires cURL 7.76 or newer. The bearer is supplied over standard input and does not enter the process argument list.

```sh
set +x
POSTGRIP_API_URL="${POSTGRIP_SERVICE_URL:-${POSTGRIP_URL}}"
: "${POSTGRIP_API_URL:?set POSTGRIP_URL or the plane-specific URL}"
: "${POSTGRIP_TOKEN:?set POSTGRIP_TOKEN}"
: "${POSTGRIP_OPERATION_ID:?set POSTGRIP_OPERATION_ID to a percent-encoded path value}"
: "${POSTGRIP_IDEMPOTENCY_KEY:?set POSTGRIP_IDEMPOTENCY_KEY for this request}"
: "${POSTGRIP_IF_MATCH:?set POSTGRIP_IF_MATCH for this request}"
curl \
  --config \
  - \
  --fail-with-body \
  --silent \
  --show-error \
  --request \
  POST \
  --header \
  "Idempotency-Key: ${POSTGRIP_IDEMPOTENCY_KEY}" \
  --header \
  "If-Match: ${POSTGRIP_IF_MATCH}" \
  "${POSTGRIP_API_URL}/api/v1/services/configuration-operations/${POSTGRIP_OPERATION_ID}/abandon" <<EOF
header = "Authorization: Bearer ${POSTGRIP_TOKEN}"
EOF
```

## Equivalent raw HTTP

These snippets expose the exact wire request for agents and tools. Prefer the typed plane client in application code.

### Go

```go
baseURL := os.Getenv("POSTGRIP_SERVICE_URL")
if baseURL == "" { baseURL = os.Getenv("POSTGRIP_URL") }
endpoint, err := url.Parse(baseURL + "/api/v1/services/configuration-operations/" + url.PathEscape(os.Getenv("POSTGRIP_OPERATION_ID")) + "/abandon")
if err != nil { return err }
var body io.Reader
request, err := http.NewRequestWithContext(ctx, "POST", endpoint.String(), body)
if err != nil { return err }
request.Header.Set("Authorization", "Bearer "+os.Getenv("POSTGRIP_TOKEN"))

request.Header.Set("Idempotency-Key", os.Getenv("POSTGRIP_IDEMPOTENCY_KEY"))
request.Header.Set("If-Match", os.Getenv("POSTGRIP_IF_MATCH"))
client := &http.Client{
    CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
}
response, err := client.Do(request)
```

### TypeScript

```ts
const baseUrl = process.env.POSTGRIP_SERVICE_URL ?? process.env.POSTGRIP_URL;
if (!baseUrl) throw new Error("configure POSTGRIP_URL");
const url = new URL(baseUrl + "/api/v1/services/configuration-operations/" + encodeURIComponent(process.env.POSTGRIP_OPERATION_ID ?? "") + "/abandon");

const response = await fetch(url, {
  method: "POST",
  redirect: "manual",
  headers: { Authorization: `Bearer ${process.env.POSTGRIP_TOKEN}`,  "Idempotency-Key": process.env.POSTGRIP_IDEMPOTENCY_KEY, "If-Match": process.env.POSTGRIP_IF_MATCH, }
});
```

### Python

```python
base_url = os.environ.get("POSTGRIP_SERVICE_URL") or os.environ["POSTGRIP_URL"]
endpoint = base_url + '/api/v1/services/configuration-operations/' + urllib.parse.quote(os.environ['POSTGRIP_OPERATION_ID'], safe='') + '/abandon'
request = urllib.request.Request(endpoint, method='POST')
request.add_header('Authorization', f"Bearer {os.environ['POSTGRIP_TOKEN']}")

request.add_header('Idempotency-Key', os.environ["POSTGRIP_IDEMPOTENCY_KEY"])
request.add_header('If-Match', os.environ["POSTGRIP_IF_MATCH"])
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, target):
        return None

with urllib.request.build_opener(_NoRedirect()).open(request) as response:
    result = json.load(response)
```

## Related operations

- [adoptGitHubRepository](./adoptGitHubRepository.md) — Adopt GitHub Repository
- [applyPostGripConfigurationPlan](./applyPostGripConfigurationPlan.md) — Apply PostGrip Configuration Plan
- [applyServiceVariables](./applyServiceVariables.md) — Apply Service Variables
- [attachTargetService](./attachTargetService.md) — Attach Target Service
- [bindServiceVolume](./bindServiceVolume.md) — Bind Service Volume
- [clearServiceRepositoryCredential](./clearServiceRepositoryCredential.md) — Clear Service Repository Credential
- [clearServiceVariableValue](./clearServiceVariableValue.md) — Clear Service Variable Value
- [clearTargetServiceConnection](./clearTargetServiceConnection.md) — Clear Target Service Connection

[Back to Service index](./README.md)
