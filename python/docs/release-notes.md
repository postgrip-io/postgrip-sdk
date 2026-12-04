# Release notes

## Unreleased

- Service contract bundle `ccd84bb9…`: `getServiceStatus` answers, for an app
  with a linked repository, `defaultBranchDeployment`: the repository's
  default `branch`, whether a push to it `deploys`, and, when it does, the
  `environmentId` and `environmentName` it deploys to. It judges every
  environment of the app with the push webhook's own selection, whatever the
  `environment` query selects. New type
  `OpenAPIServiceDefaultBranchDeployment`; optional field on
  `OpenAPIServiceStatus`.

- Service contract bundle `f2ed5819…`: creating an app whose `github`
  repository is bound to a connected GitHub account (by `installationRef` or
  the owner rule) reads the repository through that account and stores its
  GitHub ID as `externalRepoId`. A repository the account cannot see is refused
  with `422 GITHUB_REPOSITORY_NOT_VISIBLE`, a GitHub that does not answer with
  `502 GITHUB_UNAVAILABLE`, and an account that changed during the request
  with `409 GITHUB_ACCOUNT_CHANGED`. `updateServiceRepository` refuses to
  change a bound app's provider, owner, name or `externalRepoId` with `409
  CONFIGURATION_IMMUTABLE`. Descriptions only: no generated type changes.

- The managed `Agent` keeps its long poll's `wait_seconds` within the Agent
  contract's maximum of 30. It sent `int(poll_interval)`, so a `poll_interval`
  above 30 seconds asked the server to hold the poll longer than the contract
  allows. A `poll_interval` of 1 to 30 seconds sends the same value as before;
  a longer one holds for 30 seconds and still waits its full interval between
  empty polls.

- `SandboxClient.wait_until_running` bounds each read by its `timeout`, the
  way Go's `WaitUntilRunning` does. A slow or stalled read, including name
  resolution and connection setup, used to keep the wait going until it
  answered or the socket timed out; the wait now ends at the deadline, and
  the `TimeoutError` names the last observed state (or
  `unknown`) and is raised from the cancelled read's `RequestCancelled`. A
  sleep that reaches the deadline no longer makes one more read, and a state
  the agent has not observed yet is noted in the message.

- Every `poll_interval` and wait `timeout` is validated: `Agent`,
  `WorkflowHandle.result` and `result_sync`, `WorkflowUpdateHandle.result`,
  every `watch_events`, `Client.execute_workflow`, `WorkflowClient.execute`,
  `WorkflowHandle.query` and `execute_update`, and
  `SandboxClient.wait_until_running`. A zero or negative `poll_interval`
  polled in a tight loop and NaN hung `asyncio.sleep`; a NaN or infinite
  `timeout` never expired and a zero or negative one gave up after one read.
  A value that is not a positive number of seconds no greater than
  2_147_483.647 now raises `ValueError` before the first request, so the
  `execute` calls start no workflow and `query` and `execute_update` send no
  task. Omit `timeout` (or pass `None`) for an unbounded result wait.

- `workflow.now()` returns logical time from durable history instead of the
  wall time when each workflow task ran. It starts at the workflow's
  `WorkflowExecutionStarted` event, or the workflow task's `created_at`, and
  advances to the time of each consumed command, resolved timer fire and
  observed cancellation, in UTC milliseconds. Redelivering the same history
  yields the same values and commands.

- `workflow.CancellationScope` is local to each concurrent branch. An
  `asyncio.gather` sibling started while another branch was inside
  `CancellationScope.non_cancellable` inherited that scope, so after
  cancellation its `workflow.sleep` scheduled a new timer instead of raising
  `CancelledFailure`, and overlapping scopes that exited out of order removed
  each other. A scope now applies only to the branch that enters it and to
  tasks started inside it.

- `SandboxClient.exec` bounds the output it collects. Its new
  `max_output_bytes` argument defaults to
  `SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES` (64 MiB). More output closes the
  session and raises `SandboxOutputLimitError`, which carries the bound; the
  partial output and exit status are discarded. Use `open_session` to stream
  larger output. Sandbox sessions also refuse a relay message larger than
  `SANDBOX_RELAY_MAX_FRAME_BYTES` instead of buffering it, ending the session
  without an exit status.

- The managed `Agent` ties task work to its lease. When a lease renewal is
  answered with a terminal or not-leased `409`, the Agent cancels the task's
  asyncio task and reports nothing for it, even if the code catches the
  cancellation; an activity heartbeat answered that way also stops
  reporting. Before, an activity that did not heartbeat ran to completion
  and a workflow kept scheduling commands for a task another Agent or
  PostGrip now owned.

- The agent sanitizes the error text it publishes for a failed or blocked
  task, including `failed` events: control characters become spaces,
  recognized credentials become `[REDACTED]`, and the text is bounded to 2048
  code points. The rules are shared by every SDK language.

- `wait_until_running` reads a `failed` sandbox at the current generation, as
  readiness already was and as the TypeScript client does: a `failed` left
  over from the previous generation, as right after `start` on a failed
  sandbox, no longer ends the wait before the agent observes the request.

- Service contract bundle `818e166a…`: the generated `ServiceTarget` type
  gains `volumeName` and `imageRef`, which a worker-managed database's create
  set: the volume name, and for PostgreSQL the image. Both are absent for a
  connected service. `putTargetServiceConnection` and
  `clearTargetServiceConnection` refuse a worker-managed database with `409
  MANAGED_DATABASE_CONNECTION`: its Worker generates and keeps the password.
  The `WORKER_LOST` deployment `errorCode` also covers a removed Worker.

- Service contract bundle `33186029…`: `projects.rotate_service_token`
  (`rotateServiceToken`, `services:admin`) makes a new `pgsvc_` bearer token
  for a ZVEC, LadybugDB or NodeDB service, stores it as its production
  environment's secret variable `POSTGRIP_SERVICE_AUTH_TOKEN`, and PostGrip
  redeploys the environment's latest deployment once the configuration
  operation has stored it, even if the caller has gone away. The body
  (`OpenAPIServiceTokenRotateRequest`) takes an optional `environmentId`;
  `idempotency_key` is required and `if_match`, the token variable's ETag from
  `variables.list_service_variables`, is optional. The token is shown once:
  the `202` answer (`OpenAPIServiceTokenRotationResponse`) sets `token` only
  the first time. A replay of the same key answers `token` `None` with
  `receipt["replayed"]`, and PostGrip keeps no copy, so a lost answer is not
  recoverable from a retry: rotate again with a new key.
  `projects.get_service_token_rotation` (`getServiceTokenRotation`,
  `services:config:read`) reads the rotation (`OpenAPIServiceTokenRotation`:
  `state`, `configurationOperationId`, `deploymentId`, `errorCode`) and never
  answers the token. Both are on `ServiceClient` and `AsyncServiceClient` and
  in the generated administration protocols. The
  `createManagedTargetService` description now says a resend continues the
  create within 24 hours.
- Service contract bundle `9b165921…`:
  `target_services.create_managed_target_service` (`createManagedTargetService`,
  `services:admin`) creates a worker-managed PostgreSQL or SQLite on a Worker
  from an `OpenAPICreateManagedTargetServiceRequest` (`kind`, `workerId`,
  `name`, `slug`, `volumeName`, an optional `appId`, and for PostgreSQL
  `imageRef` with optional `databaseName`, `dbUser` and `port`). It requires
  `idempotency_key` and `if_match`, the service catalog's ETag. There is no
  password key; the Worker derives and keeps it. The `201` answer
  (`OpenAPICreateManagedTargetServiceResponse`) carries `target`,
  `configurationRevision` and `receipt`: the volume and container exist and
  there is no configuration operation to wait for. A resend with the same key
  continues a create that did not finish.
  `target_services.list_service_postgre_sql_images`
  (`listServicePostgreSQLImages`) answers the official image catalog
  (`OpenAPIServicePostgreSQLImageCatalog`) `imageRef` is chosen from, only the
  images for one Worker's platform with `worker_id`.
- Service contract bundle `bcc80411…`: an HTTP service (web, backend, ZVEC or
  LadybugDB) takes its credential through `putTargetServiceConnection`.
  `put_target_service_connection` keeps its signature; its body
  (`OpenAPITargetServiceConnectionRequest`) carries exactly one of `password`
  (PostgreSQL), no longer a required key, or the new `http`
  (`OpenAPITargetServiceHTTPCredential`: `scheme` one of `none`, `basic`,
  `bearer` or `api_key`, with `username` and `password`, `token`, or
  `headerName` and `value`; `none` clears it). Sending `http` needs a Worker
  with `target_http_auth_v1`, otherwise `409 WORKER_UPGRADE_REQUIRED`.
  `OpenAPIServiceTarget` gains `httpAuth` (`OpenAPITargetServiceHTTPAuth`:
  `scheme`, with `username` for `basic` and `headerName` for `api_key`, never
  a secret). `checkService` probes an HTTP service with one `GET` from its
  Worker: the answer (`OpenAPIServiceOperationResponse`) gains `httpStatus`,
  and a `401` or `403` is `409 SERVICE_AUTHENTICATION_FAILED`.
- Service contract bundle `5dba38d5…`: a failed deployment's `errorCode` is one
  of a closed set: `BUILD_FAILED`, `IMAGE_PULL_FAILED`, `HEALTHCHECK_FAILED`,
  `REQUIRED_SECRET_MISSING`, `WORKER_LOST`, `DEPLOYMENT_QUEUE_TIMEOUT`, or
  `DEPLOYMENT_FAILED` for anything unclassified. `errorMessage` is a fixed
  sentence per code, never the Worker's text; the build log keeps the detail.
  The types do not change.
- Worker contract bundle `a20586b1…`: `WorkerClient` and `AsyncWorkerClient`
  gain `removal_impact` (`getWorkerRemovalImpact`) and `remove`
  (`removeWorker`, `workers:admin`). `removal_impact` answers what the removal
  would delete or change and its `etag`. `remove` requires `idempotency_key`
  and `if_match`, the impact's `etag`, both validated before any request. A
  changed impact answers `412` `PRECONDITION_FAILED` and a Worker with managed
  volumes `409` `WORKER_HAS_MANAGED_VOLUMES`; nothing is changed.
- Service contract bundle `0fd58ddb…`: `repositories.list_service_git_hub_accounts`
  lists the organization's connected GitHub accounts, and
  `configuration_operations.abandon_service_configuration_operation` ends a
  failed or blocked delete as `abandoned` without contacting a Worker.
  Runtime-log settings are per app per Worker:
  `update_service_runtime_log_settings` no longer takes `environment_id`, and
  `trim_service_build_logs` and `flush_service_build_logs` take an optional
  `environment_id`.
  The Compose file read answers an `etag`, and its write takes an optional
  `If-Match` (`412` when stale). Default runtime-log and traffic settings
  answer `isDefault: true`, and traffic windows add `6h` and `5d`. A project's
  repository answers `bound` and, for GitHub, `gitHubInstallationRef`, and a
  GitHub create may name `repository.installationRef`
  (`409 GITHUB_INSTALLATION_REQUIRED` or `GITHUB_INSTALLATION_MISMATCH`). A
  private GitLab or Bitbucket repository is refused with
  `422 REPOSITORY_NOT_PUBLIC`.
- Service contract bundle `cc37cae6…`: `OpenAPICreateServiceProjectRequest`
  (and `projects.create_service_project`) takes `repository` as an optional
  key. A `zvec` or `ladybugdb` project left without one is built from its
  engine's public repository; any other project still needs one and is refused with
  `400 VALIDATION`. A backend's `serverType` is `docker` or `podman`
  (`400 VALIDATION` otherwise). `OpenAPIServiceTarget` gains the read-only
  `snapshotCovered` for a connected SQLite file, and
  `OpenAPIServiceRemovalVolumeImpact` gains `mountedByDeploymentIds`.
  `checkService` answers `409` `SERVICE_AUTHENTICATION_FAILED` or
  `SERVICE_FILE_NOT_FOUND`, attaching a missing SQLite file answers `409`
  `SERVICE_FILE_NOT_FOUND`, deleting a mounted volume answers `409`
  `VOLUME_MOUNTED`, and a deployment that stays queued for 30 minutes fails
  with `errorCode` `DEPLOYMENT_QUEUE_TIMEOUT`.
- Agent `Connection` gains `cancel_task` and `TaskClient` gains `cancel`,
  which end a task that has not finished (`cancelTask`): it becomes `failed`
  with `result.failure.type` `TaskCancelled`. A finished task raises
  `409 TASK_TERMINAL` and a workflow's own task `409 TASK_OWNED_BY_WORKFLOW`.
  `postgrip.agent` exports `CancelTaskRequest`.
- Task sends, signals and signal-with-start take an optional
  `idempotency_key`: `TaskClient.enqueue`, `WorkflowClient.signal_with_start`,
  `WorkflowHandle.signal` and `signal_sync`, and `Connection.enqueue_task`,
  `signal_workflow` and `signal_with_start_workflow`. A key is sent only when
  given, is checked before sending, and lets `enable_retries` retry the send;
  the SDK never generates one. A key passed to the generated `openapi` calls
  is now checked and makes the send retryable too. A keyed
  `WorkflowClient.signal_with_start` needs an explicit `workflow_id` and raises
  `ValueError` before sending without one, because the ID it would generate
  differs on every call.
- `is_terminal_task_mutation`, which the Agent runtime uses to stop renewing a
  lease and to raise `CancelledFailure` from `activity.heartbeat()`, also reads
  a `409` with code `TASK_CANCELLED` as terminal.
- `WorkerClient` and `AsyncWorkerClient` gain `storage_destinations`, which
  lists the organization's storage destinations (`listStorageDestinations`),
  ordered by name and not paged. A destination's `id` is the
  `storageDestinationId` that `update_snapshot_settings` takes. No credential
  is answered.
- `WorkerClient` and `AsyncWorkerClient` gain the Worker snapshot operations:
  `snapshot_status`, `snapshots`, `take_snapshot`, `snapshot_settings` and
  `update_snapshot_settings`. The two mutations require `idempotency_key`.
  `take_snapshot` (and `openapi.create_worker_snapshot`) uses a 6-minute
  timeout, never less than the configured one, and never retries a `502` or
  `504`, because a resend takes another snapshot. `signingKey` is write-only:
  settings answer `hasSigningKey`.
- A managed workflow runtime's Agent `Connection` or `Client.connect` without an
  address now connects to the `POSTGRIP_AGENTORCHESTRATOR_URL` its host Agent
  injects, ahead of `POSTGRIP_AGENT_URL` and `POSTGRIP_URL`. Previously it
  ignored that address, so on installations not served by the built-in cloud
  address the runtime polled the wrong host. Outside a managed runtime, and
  with an explicit address, resolution is unchanged.
- Agent HTTP failures, including workspace uploads, raise the new exported
  `AgentAPIError`, a `PostGripAPIError` and still a `RuntimeError`, instead of a
  `RuntimeError` carrying the server body. Its `str()` and `repr()` name only
  the method, route and status; `code`, `message`, `request_id`, `details` and
  the untrusted `response_body` remain available. A response that is not valid
  JSON fails without quoting its body.
- Agent requests run through the shared executor. `Connection(enable_retries=True)`,
  which `PostGrip(enable_retries=True)` now also sets for Agent, opts into
  bounded retry of the 18 contract-annotated reads, refreshing the delegated
  session before each attempt. A long poll's timeout is its wait plus 30
  seconds. Public-lane requests (`health` and the session refresh) no longer
  send a configured `Authorization` header, and request bodies are compact JSON.
- Service requests run through the same shared executor. `ServiceAPIError`
  keeps its fields, constructor, equality and text and subclasses the shared
  `PostGripAPIError` base. The generated low-level Service operations
  (`ServiceClient.openapi`) reject a missing or invalid required
  `Idempotency-Key` before sending and forward `If-Match` only on operations
  whose contract declares it. Service `Retry-After` parsing accepts only
  non-negative delta-seconds or an HTTP date, so `+5` or `1.5` backs off with
  jitter. Request bodies are encoded as compact JSON.
- Worker requests run through a shared contract-driven executor.
  `WorkerAPIError` keeps its fields, constructor, equality and text, and now
  subclasses an internal shared `PostGripAPIError` base that the other planes
  will also use.
- The generated low-level Worker operations (`WorkerClient.openapi`) reject a
  missing or invalid required `Idempotency-Key` before sending.
- Worker `Retry-After` parsing accepts only non-negative delta-seconds or an
  HTTP date; a signed or fractional value such as `+5` or `1.5` backs off with
  jitter instead. An oversized success body now fails with
  `ValueError("PostGrip Worker response is invalid or too large")`.
- Types the Agent convenience methods on `Connection`, `Client`,
  `WorkflowClient`, `WorkflowHandle`, `TaskClient`, `ScheduleClient` and
  `SandboxClient` with the OpenAPI-generated aliases (`Task`, `Schedule`,
  `WorkflowExecution`, `TaskEvent`, `Sandbox`, …) instead of `dict[str, Any]`,
  and types their `**options` with `typing.Unpack` over new exported option
  `TypedDict`s such as `ListTasksOptions` and `WorkflowClientStartOptions`.
  Runtime behavior, keyword names and requests are unchanged, but static type
  checkers are stricter: passing a value annotated `dict[str, Any]` where a
  request `TypedDict` is expected, reading an undeclared key from a typed
  response, or passing an undeclared keyword option now reports a type error.
  Dictionary literals with the declared keys keep type-checking.

## 0.13.0

- Consolidates Agent, Worker-management, and Service-management into one
  `postgrip` PyPI distribution with singular Python submodules.
- Adds synchronous and asynchronous one-token root facades.
- Publishes immutable detailed API reference and secure cURL examples.

## 0.12.3

- Adds the `stdin` exec argument and `SandboxSession.close_input()` so commands
  that consume input through EOF can finish without closing their output side.
- Preserves valid fast-process exit statuses when the EOF control races the
  remote close.
- Standardizes the published package metadata on Apache-2.0 licensing.

## 0.12.2

- Corrects the package README's validation commands and license link for the
  monorepo layout, and refreshes Python release references.

## 0.12.1

- Changes the default service address to `https://agentorchestrator1.postgrip.io`.
  The previous default, `agentorchestrator.postgrip.app`, does not resolve, so
  any client constructed without an explicit address or environment override
  was contacting a host that does not exist. Callers that already pass an
  address, or set `POSTGRIP_AGENT_URL`, are unaffected.
- Streams file-like sandbox workspace archives instead of reading the entire
  upload into memory.
- Tests the installed wheel in CI and again before publishing, without the
  source tree shadowing the installed package.

## 0.12.0

This release completes the hard cutover to the public SDK monorepo.

- Moves source, release automation, CI, and documentation to the monorepo.
- Regenerates the OpenAPI-owned models and typed client from the canonical contract.
- Retains the existing `postgrip` PyPI package name and public API.

## 0.11.0

This release documents and packages the current managed workflow runtime model for the Python SDK.

- Adds the `workflow.runtime` submission path through `client.task.workflow_runtime(...)`.
- Documents delegated runtime credentials through `Client.connect()` inside managed runtimes.
- Documents SDK-owned workflow UI metadata stored under `postgrip.ui`.
- Covers workflow history replay, schedules, child workflows, continue-as-new, signals, queries, updates, cancellation, activity heartbeats, milestones, stdout/stderr task events, typed protocol objects, and `py.typed` packaging.
- Keeps the package version aligned with the published `v0.11.0` GitHub release.
