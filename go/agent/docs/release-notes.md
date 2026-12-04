---
title: Release notes
layout: default
nav_order: 7
---

# Release notes

## Unreleased

- Service contract bundle `ccd84bb9…`: `getServiceStatus` answers, for an app
  with a linked repository, `defaultBranchDeployment`: the repository's
  default `branch`, whether a push to it `deploys`, and, when it does, the
  `environmentId` and `environmentName` it deploys to. It judges every
  environment of the app with the push webhook's own selection, whatever the
  `environment` query selects. New type
  `service.ServiceDefaultBranchDeployment`; optional field
  `ServiceStatus.DefaultBranchDeployment`.

- Service contract bundle `f2ed5819…`: creating an app whose `github`
  repository is bound to a connected GitHub account (by `installationRef` or
  the owner rule) reads the repository through that account and stores its
  GitHub ID as `externalRepoId`. A repository the account cannot see is refused
  with `422 GITHUB_REPOSITORY_NOT_VISIBLE`, a GitHub that does not answer with
  `502 GITHUB_UNAVAILABLE`, and an account that changed during the request
  with `409 GITHUB_ACCOUNT_CHANGED`. `updateServiceRepository` refuses to
  change a bound app's provider, owner, name or `externalRepoId` with `409
  CONFIGURATION_IMMUTABLE`. Descriptions only: no generated type changes.

- `workflow.Context.Now()` returns logical time from durable history instead
  of the wall time when each workflow task ran. It starts at the workflow's
  `WorkflowExecutionStarted` event, or the workflow task's creation time, and
  advances to the time of each consumed command, resolved timer fire, applied
  update boundary and observed cancellation, in UTC milliseconds. Redelivering
  the same history yields the same values and commands. A new timer's
  `fireAt` is still wall time plus its duration.

- The worker sanitizes the error text it publishes for a failed or blocked
  task: control characters become spaces, recognized credentials become
  `[REDACTED]`, and the text is bounded to 2048 code points. The rules are
  shared by every SDK language.

- `SandboxClient.WaitUntilRunning` reads a `failed` sandbox at the current
  generation, as readiness already was and as the TypeScript client does: a
  `failed` left over from the previous generation, as right after `Start` on a
  failed sandbox, no longer ends the wait before the agent observes the
  request.

- Service contract bundle `818e166a…`: `OpenAPIServiceTarget` gains
  `VolumeName` and `ImageRef` (`*string`), which a worker-managed database's
  create set: the volume name, and for PostgreSQL the image. Both are nil for a
  connected service. `putTargetServiceConnection` and
  `clearTargetServiceConnection` refuse a worker-managed database with `409
  MANAGED_DATABASE_CONNECTION`: its Worker generates and keeps the password.
  The `WORKER_LOST` deployment `errorCode` also covers a removed Worker.

- Service contract bundle `33186029…`: `ProjectsClient.RotateToken`
  (`rotateServiceToken`, `services:admin`) makes a new `pgsvc_` bearer token
  for a ZVEC, LadybugDB or NodeDB service, stores it as its production
  environment's secret variable `POSTGRIP_SERVICE_AUTH_TOKEN`, and PostGrip
  redeploys the environment's latest deployment once the configuration
  operation has stored it, even if the caller has gone away. It takes an
  `OpenAPIRotateServiceTokenRequestBody` (an optional `EnvironmentId`) and
  `WriteOptions`: `IdempotencyKey` is required and validated before any
  request; `IfMatch`, the token variable's ETag from
  `ServiceVariablesClient.List`, is optional and is sent only when set.
  The token is shown once: the `202` answer
  (`OpenAPIServiceTokenRotationResponse`) sets `Token` only the first time.
  A replay of the same key answers `Token` nil with `Receipt.Replayed`, and
  PostGrip keeps no copy, so a lost answer is not recoverable from a retry:
  rotate again with a new key. `ProjectsClient.TokenRotation`
  (`getServiceTokenRotation`, `services:config:read`) reads the rotation
  (`OpenAPIServiceTokenRotation`: `State`, `ConfigurationOperationId`,
  `DeploymentId`, `ErrorCode`) and never answers the token. The
  `createManagedTargetService` description now says a resend continues the
  create within 24 hours.
- Service contract bundle `9b165921…`: `TargetServicesClient.CreateManaged`
  (`createManagedTargetService`, `services:admin`) creates a worker-managed
  PostgreSQL or SQLite on a Worker from an
  `OpenAPICreateManagedTargetServiceRequest` (`Kind`, `WorkerId`, `Name`,
  `Slug`, `VolumeName`, an optional `AppId`, and for PostgreSQL `ImageRef` with
  optional `DatabaseName`, `DbUser` and `Port`). It takes `WriteOptions`: the
  `Idempotency-Key` and the service catalog's ETag as `If-Match` are both
  required and validated before any request. There is no password field; the
  Worker derives and keeps it. The `201` answer
  (`OpenAPICreateManagedTargetServiceResponse`) carries `Target`,
  `ConfigurationRevision` and `Receipt`: the volume and container exist and
  there is no configuration operation to wait for. A resend with the same key
  continues a create that did not finish. `TargetServicesClient.PostgreSQLImages`
  (`listServicePostgreSQLImages`) answers the official image catalog
  (`OpenAPIServicePostgreSQLImageCatalog`) `ImageRef` is chosen from, only the
  images for one Worker's platform when `OpenAPIListServicePostgreSQLImagesQuery`
  names its `WorkerId`.
- Service contract bundle `bcc80411…`: an HTTP service (web, backend, ZVEC or
  LadybugDB) takes its credential through `putTargetServiceConnection`.
  `TargetServicesClient.PutConnection` keeps its signature; its body
  (`OpenAPITargetServiceConnectionRequest`) carries exactly one of `Password`
  (PostgreSQL) or the new `Http` (`TargetServiceHTTPCredential`: `Scheme` one
  of `none`, `basic`, `bearer` or `api_key`, with `Username` and `Password`,
  `Token`, or `HeaderName` and `Value`; `none` clears it). Source change:
  `Password` is now optional, so it is a `*string` rather than a `string`;
  set it with a pointer. Sending `Http` needs a Worker with
  `target_http_auth_v1`, otherwise `409 WORKER_UPGRADE_REQUIRED`.
  `OpenAPIServiceTarget` gains `HttpAuth` (`TargetServiceHTTPAuth`: `Scheme`,
  with `Username` for `basic` and `HeaderName` for `api_key`, never a secret).
  `checkService` probes an HTTP service with one `GET` from its Worker: the
  answer (`OpenAPIServiceOperationResponse`) gains `HttpStatus`, and a `401`
  or `403` is `409 SERVICE_AUTHENTICATION_FAILED`.
- Service contract bundle `5dba38d5…`: a failed deployment's `errorCode` is one
  of a closed set: `BUILD_FAILED`, `IMAGE_PULL_FAILED`, `HEALTHCHECK_FAILED`,
  `REQUIRED_SECRET_MISSING`, `WORKER_LOST`, `DEPLOYMENT_QUEUE_TIMEOUT`, or
  `DEPLOYMENT_FAILED` for anything unclassified. `errorMessage` is a fixed
  sentence per code, never the Worker's text; the build log keeps the detail.
  The types do not change.
- Worker contract bundle `a20586b1…`: `worker.Client` gains `RemovalImpact`
  (`getWorkerRemovalImpact`) and `Remove` (`removeWorker`, `workers:admin`).
  `RemovalImpact` answers what the removal would delete or change and its
  `Etag`. `Remove` takes `RemoveOptions` with the required `IdempotencyKey`
  and `IfMatch`, the impact's `Etag`, both validated before any request. A
  changed impact answers `412` `PRECONDITION_FAILED` and a Worker with managed
  volumes `409` `WORKER_HAS_MANAGED_VOLUMES`; nothing is changed. The Worker
  client now forwards `If-Match` where an operation declares it.
- Service contract bundle `0fd58ddb…`: `ServiceRepositoriesClient.ListGitHubAccounts`
  lists the organization's connected GitHub accounts, and
  `ServiceConfigurationOperationsClient.Abandon` ends a failed or blocked
  delete as `abandoned` without contacting a Worker. Runtime-log settings are
  per app per Worker: `ServiceRetentionClient.UpdateRuntime` and
  `OpenAPIClient.UpdateServiceRuntimeLogSettings` no longer take a query
  (`OpenAPIUpdateServiceRuntimeLogSettingsQuery` is removed), and `TrimBuild`,
  `FlushBuild`, `TrimServiceBuildLogs` and `FlushServiceBuildLogs` take an
  `OpenAPITrimServiceBuildLogsQuery` or `OpenAPIFlushServiceBuildLogsQuery`
  with an optional `EnvironmentId`. `OpenAPIPutServiceComposeFileHeaders` gains
  an optional `IfMatch`.
  The Compose file read answers an `etag`, and its write takes an optional
  `If-Match` (`412` when stale). Default runtime-log and traffic settings
  answer `isDefault: true`, and traffic windows add `6h` and `5d`. A project's
  repository answers `bound` and, for GitHub, `gitHubInstallationRef`, and a
  GitHub create may name `repository.installationRef`
  (`409 GITHUB_INSTALLATION_REQUIRED` or `GITHUB_INSTALLATION_MISMATCH`). A
  private GitLab or Bitbucket repository is refused with
  `422 REPOSITORY_NOT_PUBLIC`.
- Service contract bundle `cc37cae6…`: `service.OpenAPICreateServiceProjectRequest.Repository`
  is now an optional `*OpenAPIServiceRepositoryWriteRequest` (`omitempty`)
  instead of a required value; callers that set it take its address. A `zvec`
  or `ladybugdb` project left without one is built from its engine's public
  repository; any other project still needs one and is refused with
  `400 VALIDATION`. A backend's `ServerType` is `docker` or `podman`
  (`400 VALIDATION` otherwise). `OpenAPIServiceTarget` gains the read-only
  `SnapshotCovered *bool` for a connected SQLite file, and
  `OpenAPIServiceRemovalVolumeImpact` gains `MountedByDeploymentIds`.
  `checkService` answers `409` `SERVICE_AUTHENTICATION_FAILED` or
  `SERVICE_FILE_NOT_FOUND`, attaching a missing SQLite file answers `409`
  `SERVICE_FILE_NOT_FOUND`, deleting a mounted volume answers `409`
  `VOLUME_MOUNTED`, and a deployment that stays queued for 30 minutes fails
  with `ErrorCode` `DEPLOYMENT_QUEUE_TIMEOUT`.
- `client.Connection` gains `CancelTask` and `client.TaskClient` gains
  `Cancel`, which end a task that has not finished (`cancelTask`): it becomes
  `failed` with `result.failure.type` `TaskCancelled`. A finished task fails
  with `409 TASK_TERMINAL` and a workflow's own task with
  `409 TASK_OWNED_BY_WORKFLOW`. The body is the new `protocol.CancelTaskRequest`
  (alias `client.CancelTaskRequest`).
- Task sends, signals and signal-with-start take an optional `Idempotency-Key`:
  `EnqueueInput.IdempotencyKey`, `SignalWithStartOptions.IdempotencyKey`, or
  `client.WithIdempotencyKey(ctx, key)` for `WorkflowHandle.Signal` and the
  `Connection` calls. A key is sent only when given, is checked before
  sending, and lets `EnableRetries` retry the send; the SDK never generates
  one. `OpenAPI().Do` now forwards a header the operation declares, and still
  refuses any other.
- The Go `worker.Worker` stops a task whose heartbeat answers `409
  TASK_CANCELLED`, or says the task is terminal or no longer leased: the task
  context is cancelled, renewal stops and nothing is reported. Previously it
  ran the task to the end and logged the refused report. `activity.Heartbeat`
  returns a `*failure.Cancelled` for the same answer, as in TypeScript and
  Python. Other heartbeat failures are still only logged.
- `worker.Client` gains `StorageDestinations`, which lists the organization's
  storage destinations (`listStorageDestinations`), ordered by name and not
  paged. A destination's `Id` is the `StorageDestinationId` that
  `UpdateSnapshotSettings` takes. No credential is answered.
- `worker.Client` gains the Worker snapshot operations: `SnapshotStatus`,
  `Snapshots`, `TakeSnapshot`, `SnapshotSettings` and `UpdateSnapshotSettings`.
  The two mutations require an idempotency key. `TakeSnapshot` (and
  `OpenAPI().CreateWorkerSnapshot`) raises the HTTP client's timeout to 6
  minutes for the call and never retries a `502` or `504`, because a resend
  takes another snapshot. `SigningKey` is write-only: settings answer
  `HasSigningKey`.
- A managed workflow runtime's `client.NewConnection` with an empty `Address`
  now connects to the `POSTGRIP_AGENTORCHESTRATOR_URL` its host Agent injects,
  ahead of `POSTGRIP_AGENT_URL` and `POSTGRIP_URL`. Previously it ignored that
  address, so on installations not served by the built-in cloud address the
  runtime polled the wrong host. Outside a managed runtime, and with an
  explicit `Address`, resolution is unchanged.
- `protocol.PollTaskResponse`, `protocol.Sandbox`, `protocol.TaskResult` and
  `protocol.SandboxCreateRequest` (and their `client` aliases) keep an explicit
  JSON `null` for their optional nullable properties when a decoded value is
  re-encoded. A decoded `TaskResult` no longer re-encodes absent
  `started_at`/`finished_at` as year-one timestamps. Values built in code
  encode exactly as before.
- A `SandboxCreateRequest` decoded from JSON that omits `resourceLimits` or
  `networkPolicy` now sends them omitted instead of as zero-valued objects
  while they remain zero; values assigned after decoding are sent. Both
  properties are optional in the contract.
- Source compatibility: the four types gained an unexported field, so unkeyed
  composite literals of them, such as `protocol.PollTaskResponse{task, nil}`,
  no longer compile; keyed literals are unaffected. Their new `MarshalJSON`
  and `UnmarshalJSON` methods are promoted to structs that embed them
  anonymously, so such a wrapper's own JSON fields are neither encoded nor
  decoded.

## v0.13.0

- Consolidates Agent, Worker-management, Service-management, and protocol
  packages into one Go module with one-token root-client configuration.
- Adds deterministic generated clients and immutable detailed API reference
  pages for all three public planes.
- Preserves the published Go module path for compatibility.

## v0.12.3

- Signals stdin EOF after `SandboxClient.Exec` drains its input so commands
  that read to EOF can finish while output and exit-status delivery stay open.
- Adds `SandboxStream.CloseWrite` for manually managed exec sessions.
- Preserves valid fast-process exit statuses when the EOF control races the
  remote close, and pins the shared wire contract at `protocol/v0.3.1`.

## v0.12.2

- Aligns the Go SDK release number with the TypeScript and Python SDK releases.
  There are no Go API or wire-contract changes from v0.12.1.

## v0.12.1

- Changes the default service address to `https://agentorchestrator1.postgrip.io`.
  The previous default, `agentorchestrator.postgrip.app`, does not resolve, so
  any client constructed without an explicit address or environment override
  was contacting a host that does not exist. Callers that already pass an
  address, or set `POSTGRIP_AGENT_URL`, are unaffected.

## v0.12.0

This release completes the hard cutover to the public SDK monorepo.

- Changes the module path to `github.com/postgrip-io/postgrip-agent-sdks/go`.
- Pins the consolidated protocol module at `protocol/v0.3.0`.
- Moves source, releases, CI, and documentation to the monorepo.
- Removes the retired `go.postgrip.io/sdk` vanity-module dependency.

## v0.11.0

This release documents and tags the current managed workflow runtime model for the Go SDK.

- Adds the `workflow.runtime` submission path through `client.Task.WorkflowRuntime`.
- Documents delegated runtime credentials for managed runtimes launched by a host PostGrip agent.
- Documents SDK-owned workflow UI metadata stored under `postgrip.ui`.
- Covers workflow history replay, schedules, child workflows, continue-as-new, signals, cancellation, activity heartbeats, milestones, stdout/stderr task events, structured failures, and determinism checks.
- Keeps the Go module tag aligned with the published `v0.11.0` GitHub release.
