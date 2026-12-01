import type {
  BackfillScheduleRequest,
  BackfillScheduleResponse,
  CreateSandboxSessionRequest,
  CreateSandboxSessionResponse,
  CreateScheduleRequest,
  Sandbox,
  SandboxCreateRequest,
  SandboxListResponse,
  SandboxWorkspace,
  SandboxWorkspaceListResponse,
  Namespace,
  EnqueueTaskRequest,
  PauseScheduleRequest,
  PollTaskResponse,
  Schedule,
  ScheduleState,
  TriggerScheduleRequest,
  TriggerScheduleResponse,
  UnpauseScheduleRequest,
  UpdateScheduleRequest,
  CancelTaskRequest,
  CancelWorkflowRequest,
  TerminateWorkflowRequest,
  Task,
  TaskEvent,
  TaskEventInput,
  TaskEventPage,
  TaskResult,
  TaskState,
  WorkflowExecution,
  WorkflowCountResponse,
  WorkflowHistoryEvent,
  WorkflowHistoryPage,
  SignalWorkflowRequest,
  SignalWithStartWorkflowRequest,
  SignalWithStartWorkflowResponse,
} from './types.js';
import {
  HEADER_AGENT_SIGNATURE,
  HEADER_AGENT_SIGNATURE_KEY_ID,
  HEADER_AGENT_SIGNATURE_TIMESTAMP,
} from './_signing_headers.js';
import {
  encodeOpenAPIQuery,
  OpenAPIClient,
  resolveOpenAPIOperation,
  type OpenAPIOperationId,
  type OpenAPIComponents,
  type OpenAPIRequestOptions,
  type OpenAPIResponseBody,
} from './generated/openapi.js';
import { defaultPostGripEnvironment, validateBaseUrl, type PostGripEnvironment } from '../internal/config.js';
import { readBoundedResponseBody } from '../internal/http.js';
import { apiErrorFields, configuredTimeoutMs, Executor, type SignableRequest } from '../internal/transport.js';
import { AgentAPIError } from './errors.js';
import { sendWorkspaceArchive } from './_archive_upload.js';
import {
  iterateHistoryPages,
  historyPageQuery,
  resolveHistoryLimits,
  type HistoryLimits,
  type HistoryPageOptions,
} from './_history.js';

export type { HistoryLimits, HistoryPageOptions };

/**
 * An optional `Idempotency-Key` for a task send (enqueueTask), a signal
 * (signalWorkflow) or a signal-with-start. With a key, a resend of the same
 * request within 24 hours answers the first request's stored result (marked
 * `Idempotent-Replayed: true`) instead of sending or signalling again, and a
 * connection with `enableRetries` retries the request. A key names one
 * request: reusing it with another body answers 409 `IDEMPOTENCY_CONFLICT`.
 * It must be 1 to 128 visible ASCII characters; an invalid key fails before
 * sending. Without a key every request runs.
 */
export interface IdempotencyOptions {
  readonly idempotencyKey?: string;
}

export interface ConnectionOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  headers?: HeadersInit;
  insecureDevelopment?: boolean;
  /**
   * Common tenant-bound bearer sent on management requests. Treat it as an
   * opaque value loaded from `POSTGRIP_TOKEN` unless supplied explicitly.
   */
  authToken?: string;
  agentAuth?: AgentAuthOptions;
  /**
   * Opt-in bounded retry of contract-eligible operations: annotated bounded
   * reads. Signed runtime actions, protocol operations and uploads never retry.
   */
  enableRetries?: boolean;
  /**
   * Bound on each HTTP exchange in milliseconds, from 1 to 2147483647; defaults
   * to 30000. A long poll's lifetime is its wait plus 30 seconds when that is
   * longer. An earlier `signal` abort still wins.
   */
  timeoutMs?: number;
  /**
   * Bounds each automatic walk of a task-event or workflow-history cursor
   * chain, including workflow replay fetches. A walk that would exceed it
   * throws `HistoryLimitError`. Defaults to 100,000 events and 1,000 pages.
   */
  historyLimits?: HistoryLimits;
}

export interface AgentAuthOptions {
  agentId?: string;
  workerId?: string;
  name?: string;
  host?: string;
  namespace?: string;
  queue?: string;
  accessToken?: string;
  refreshToken?: string;
  accessExpiresAt?: string;
  signingPrivateKey?: string;
}

export const DEFAULT_BASE_URL = 'https://agentorchestrator1.postgrip.io';
const AGENT_MAX_RESPONSE_BYTES = 40 << 20;
/** The contract default `wait_seconds` the server holds a poll for when it is omitted. */
const DEFAULT_POLL_WAIT_SECONDS = 20;
const RETRY_AFTER_MAX_DELAY_MS = 30_000;

interface PollTaskOptions {
  namespace?: string;
  queue: string;
  agentId?: string;
  workerId?: string;
  waitSeconds?: number;
  taskTypes?: string[];
  signal?: AbortSignal;
}

/** The variables a host agent injects into a managed workflow runtime, beside the common ones. */
interface AgentConnectionEnvironment extends PostGripEnvironment {
  readonly POSTGRIP_AGENT_MANAGED_RUNTIME?: string;
  readonly POSTGRIP_AGENTORCHESTRATOR_URL?: string;
}

/**
 * Returns the first configured Agent Orchestrator address: the explicit option,
 * then the orchestrator URL a host agent injects into a managed workflow
 * runtime, then `POSTGRIP_AGENT_URL`, `POSTGRIP_URL` and the built-in cloud address.
 */
function resolveBaseUrl(explicit: string | undefined, environment: AgentConnectionEnvironment): string {
  const managedRuntimeUrl =
    environment.POSTGRIP_AGENT_MANAGED_RUNTIME === 'true' ? environment.POSTGRIP_AGENTORCHESTRATOR_URL : undefined;
  return explicit ?? managedRuntimeUrl ?? environment.POSTGRIP_AGENT_URL ?? environment.POSTGRIP_URL ?? DEFAULT_BASE_URL;
}

type AgentSessionResponse = OpenAPIComponents['AgentSessionResponse'];
type AgentSigningModule = typeof import('./_signing.js');
type AgentSigningKey = Awaited<ReturnType<AgentSigningModule['importSigningKeyFromBase64']>>;

export class Connection {
  readonly baseUrl: string;
  readonly openapi: OpenAPIClient;
  readonly insecureDevelopment: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: HeadersInit | undefined;
  private readonly authToken: string | undefined;
  private readonly executor: Executor;
  private readonly historyLimits: Required<HistoryLimits>;
  private agentAuth: AgentAuthOptions = {};
  private agentSessionRefresh: Promise<void> | undefined;
  // Ed25519 keypair injected by the host agent for managed workflow runtimes.
  private agentSigningKey: AgentSigningKey | undefined;
  private agentSigningPrivateKey: string | undefined;
  private agentSigningModule: Promise<AgentSigningModule> | undefined;

  private constructor(options: Required<Pick<ConnectionOptions, 'baseUrl'>> & Omit<ConnectionOptions, 'baseUrl'>) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.insecureDevelopment = options.insecureDevelopment === true;
    this.fetchImpl = options.fetch ?? fetch;
    this.headers = options.headers;
    this.authToken = options.authToken?.trim() || undefined;
    this.historyLimits = resolveHistoryLimits(options.historyLimits);
    this.executor = new Executor({
      plane: 'Agent',
      baseUrl: new URL(this.baseUrl),
      fetch: this.fetchImpl,
      managementToken: this.authToken,
      delegatedCredentials: {
        hasDelegated: () => this.hasAgentRuntimeCredentials(),
        delegated: (signal) => this.delegatedAccessToken(signal),
      },
      headers: this.headers,
      retry: {
        enabled: options.enableRetries ?? false,
        maxAttempts: 3,
        maxDelayMs: 2_000,
        retryAfterMaxDelayMs: RETRY_AFTER_MAX_DELAY_MS,
      },
      timeoutMs: configuredTimeoutMs('Agent', options.timeoutMs),
      maxResponseBytes: AGENT_MAX_RESPONSE_BYTES,
      sign: (request) => this.signAgentRequest(request),
      createError: (fields) => new AgentAPIError(fields),
    });
    this.openapi = new OpenAPIClient((id, requestOptions) => this.requestOpenAPI(id, requestOptions));
    this.configureAgentAuth(options.agentAuth ?? {});
  }

  static async connect(options: ConnectionOptions = {}): Promise<Connection> {
    const connection = Connection.create(options);
    await connection.health();
    return connection;
  }

  /** Constructs a connection without issuing a network request. */
  static create(options: ConnectionOptions = {}): Connection {
    const environment = defaultPostGripEnvironment();
    const baseUrl = resolveBaseUrl(options.baseUrl, environment);
    const authToken = options.authToken ?? environment.POSTGRIP_TOKEN;
    validateBaseUrl('Agent', baseUrl, options.insecureDevelopment);
    return new Connection({ ...options, baseUrl, authToken });
  }

  async health(): Promise<{ status: string }> {
    return this.openapi.health();
  }

  configureAgentAuth(options: AgentAuthOptions): void {
    const normalized = normalizeAgentAuthOptions(options);
    this.agentAuth = {
      ...this.agentAuth,
      ...Object.fromEntries(Object.entries(normalized).filter(([, value]) => value != null && value !== '')),
    };
    if (normalized.signingPrivateKey) {
      if (normalized.signingPrivateKey !== this.agentSigningPrivateKey) {
        this.agentSigningPrivateKey = normalized.signingPrivateKey;
        this.agentSigningKey = undefined;
      }
    }
  }

  async ensureAgentSession(options: AgentAuthOptions = {}): Promise<boolean> {
    this.configureAgentAuth(options);
    if (this.agentAuth.accessToken && accessTokenIsFresh(this.agentAuth.accessExpiresAt)) {
      return true;
    }
    if (!this.agentAuth.refreshToken) {
      throw new Error('postgrip-agent: managed runtime credentials are required; submit workflow.runtime work to a host agent instead of enrolling SDK agents');
    }
    if (!this.agentSessionRefresh) {
      this.agentSessionRefresh = this.refreshAgentSession().finally(() => {
        this.agentSessionRefresh = undefined;
      });
    }
    await this.agentSessionRefresh;
    return Boolean(this.agentAuth.accessToken);
  }

  async ready(): Promise<{ status: string; stats: Record<string, number> }> {
    return this.openapi.ready();
  }

  async listNamespaces(): Promise<Namespace[]> {
    return this.openapi.listNamespaces();
  }

  async createNamespace(name: string): Promise<Namespace> {
    return this.openapi.createNamespace({ body: { name } });
  }

  async enqueueTask<P = unknown, R = unknown>(request: EnqueueTaskRequest<P>, options: IdempotencyOptions = {}): Promise<Task<P, R>> {
    if (runtimeOnlyTaskType(request.type) && !this.hasAgentRuntimeCredentials()) {
      throw new Error('postgrip-agent: workflow tasks can only be enqueued from a managed runtime; submit workflow.runtime to an agent pool');
    }
    return this.openapi.enqueueTask({ body: request, headers: idempotencyHeaders(options) }) as Promise<Task<P, R>>;
  }

  /**
   * Ends a task that has not finished: it becomes `failed`, with
   * `result.failure.type` `TaskCancelled` and the reason, when given, in its
   * `error`. A queued task is never leased; a leased task's Agent stops it on
   * its next heartbeat. Cancelling a task already cancelled answers it
   * unchanged, so a resend is safe. A task that already finished fails with
   * 409 `TASK_TERMINAL`, and a workflow's own task with 409
   * `TASK_OWNED_BY_WORKFLOW`: cancel its workflow instead.
   */
  async cancelTask<P = unknown, R = unknown>(taskId: string, request: CancelTaskRequest = {}): Promise<Task<P, R>> {
    return this.openapi.cancelTask({ pathParameters: { taskId }, body: request }) as Promise<Task<P, R>>;
  }

  async listTasks<P = unknown, R = unknown>(options: {
    namespace?: string;
    queue?: string;
    type?: string;
    state?: TaskState;
    orderBy?: string;
    pageToken?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<Task<P, R>[]> {
    const query = new URLSearchParams();
    if (options.namespace) query.set('namespace', options.namespace);
    if (options.queue) query.set('queue', options.queue);
    if (options.type) query.set('type', options.type);
    if (options.state) query.set('state', options.state);
    if (options.orderBy) query.set('order_by', options.orderBy);
    if (options.pageToken) query.set('page_token', options.pageToken);
    if (options.limit != null) query.set('limit', String(options.limit));
    if (options.offset != null) query.set('offset', String(options.offset));
    return this.openapi.listTasks({ query }) as Promise<Array<Task<P, R>>>;
  }

  async getTask<P = unknown, R = unknown>(taskId: string, options: { signal?: AbortSignal } = {}): Promise<Task<P, R>> {
    return this.openapi.getTask({ pathParameters: { taskId }, signal: options.signal }) as Promise<Task<P, R>>;
  }

  async getTaskEventsPage(taskId: string, options: HistoryPageOptions = {}): Promise<TaskEventPage> {
    return this.openapi.listTaskEvents({
      pathParameters: { taskId },
      query: historyPageQuery(options),
      signal: options.signal,
    });
  }

  /** Follows every task-event page; aborting `signal` throws its reason before the next page or event. */
  async *iterateTaskEvents(taskId: string, options: { signal?: AbortSignal } = {}): AsyncGenerator<TaskEvent, void, void> {
    yield* iterateHistoryPages((page) => this.getTaskEventsPage(taskId, page), this.historyLimits, options.signal);
  }

  async getTaskEvents(taskId: string, options: { signal?: AbortSignal } = {}): Promise<TaskEvent[]> {
    const events: TaskEvent[] = [];
    for await (const event of this.iterateTaskEvents(taskId, options)) events.push(event);
    return events;
  }

  async createSchedule<Args extends unknown[] = unknown[]>(request: CreateScheduleRequest<Args>): Promise<Schedule<Args>> {
    return this.openapi.createSchedule({ body: request }) as Promise<Schedule<Args>>;
  }

  async listSchedules<Args extends unknown[] = unknown[]>(options: {
    namespace?: string;
    state?: ScheduleState;
    pageToken?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<Array<Schedule<Args>>> {
    const query = new URLSearchParams();
    if (options.namespace) query.set('namespace', options.namespace);
    if (options.state) query.set('state', options.state);
    if (options.pageToken) query.set('page_token', options.pageToken);
    if (options.limit != null) query.set('limit', String(options.limit));
    if (options.offset != null) query.set('offset', String(options.offset));
    return this.openapi.listSchedules({ query }) as Promise<Array<Schedule<Args>>>;
  }

  async getSchedule<Args extends unknown[] = unknown[]>(scheduleId: string): Promise<Schedule<Args>> {
    return this.openapi.getSchedule({ pathParameters: { scheduleId } }) as Promise<Schedule<Args>>;
  }

  async updateSchedule<Args extends unknown[] = unknown[]>(scheduleId: string, request: UpdateScheduleRequest<Args>): Promise<Schedule<Args>> {
    return this.openapi.updateSchedule({ pathParameters: { scheduleId }, body: request }) as Promise<Schedule<Args>>;
  }

  async deleteSchedule<Args extends unknown[] = unknown[]>(scheduleId: string): Promise<Schedule<Args>> {
    return this.openapi.deleteSchedule({ pathParameters: { scheduleId } }) as Promise<Schedule<Args>>;
  }

  async pauseSchedule<Args extends unknown[] = unknown[]>(scheduleId: string, request: PauseScheduleRequest = {}): Promise<Schedule<Args>> {
    return this.openapi.pauseSchedule({ pathParameters: { scheduleId }, body: request }) as Promise<Schedule<Args>>;
  }

  async unpauseSchedule<Args extends unknown[] = unknown[]>(scheduleId: string, request: UnpauseScheduleRequest = {}): Promise<Schedule<Args>> {
    return this.openapi.unpauseSchedule({ pathParameters: { scheduleId }, body: request }) as Promise<Schedule<Args>>;
  }

  async triggerSchedule<Args extends unknown[] = unknown[], R = unknown>(
    scheduleId: string,
    request: TriggerScheduleRequest = {},
  ): Promise<TriggerScheduleResponse<Args, R>> {
    return this.openapi.triggerSchedule({ pathParameters: { scheduleId }, body: request }) as Promise<TriggerScheduleResponse<Args, R>>;
  }

  async backfillSchedule<Args extends unknown[] = unknown[], R = unknown>(
    scheduleId: string,
    request: BackfillScheduleRequest,
  ): Promise<BackfillScheduleResponse<Args, R>> {
    return this.openapi.backfillSchedule({ pathParameters: { scheduleId }, body: request }) as Promise<BackfillScheduleResponse<Args, R>>;
  }

  async listWorkflows<R = unknown>(options: {
    namespace?: string;
    id?: string;
    runId?: string;
    type?: string;
    queue?: string;
    agentId?: string;
    state?: WorkflowExecution['state'];
    query?: string;
    orderBy?: string;
    pageToken?: string;
    searchAttributes?: Record<string, string | number | boolean>;
    limit?: number;
    offset?: number;
  } = {}): Promise<WorkflowExecution<R>[]> {
    const query = new URLSearchParams();
    if (options.namespace) query.set('namespace', options.namespace);
    if (options.id) query.set('id', options.id);
    if (options.runId) query.set('run_id', options.runId);
    if (options.type) query.set('type', options.type);
    if (options.queue) query.set('queue', options.queue);
    if (options.agentId) query.set('agent_id', options.agentId);
    if (options.state) query.set('state', options.state);
    if (options.query) query.set('query', options.query);
    if (options.orderBy) query.set('order_by', options.orderBy);
    if (options.pageToken) query.set('page_token', options.pageToken);
    if (options.limit != null) query.set('limit', String(options.limit));
    if (options.offset != null) query.set('offset', String(options.offset));
    for (const [key, value] of Object.entries(options.searchAttributes ?? {})) {
      query.set(`search.${key}`, String(value));
    }
    return this.openapi.listWorkflows({ query }) as Promise<Array<WorkflowExecution<R>>>;
  }

  async countWorkflows(options: {
    namespace?: string;
    id?: string;
    runId?: string;
    type?: string;
    queue?: string;
    agentId?: string;
    state?: WorkflowExecution['state'];
    query?: string;
    searchAttributes?: Record<string, string | number | boolean>;
  } = {}): Promise<WorkflowCountResponse> {
    const query = new URLSearchParams();
    if (options.namespace) query.set('namespace', options.namespace);
    if (options.id) query.set('id', options.id);
    if (options.runId) query.set('run_id', options.runId);
    if (options.type) query.set('type', options.type);
    if (options.queue) query.set('queue', options.queue);
    if (options.agentId) query.set('agent_id', options.agentId);
    if (options.state) query.set('state', options.state);
    if (options.query) query.set('query', options.query);
    for (const [key, value] of Object.entries(options.searchAttributes ?? {})) {
      query.set(`search.${key}`, String(value));
    }
    return this.openapi.countWorkflows({ query });
  }

  async getWorkflow<R = unknown>(workflowId: string, options: { signal?: AbortSignal } = {}): Promise<WorkflowExecution<R>> {
    return this.openapi.getWorkflow({ pathParameters: { workflowId }, signal: options.signal }) as Promise<WorkflowExecution<R>>;
  }

  async getWorkflowHistoryPage(workflowId: string, options: HistoryPageOptions = {}): Promise<WorkflowHistoryPage> {
    return this.openapi.listWorkflowHistory({
      pathParameters: { workflowId },
      query: historyPageQuery(options),
      signal: options.signal,
    });
  }

  async *iterateWorkflowHistory(workflowId: string): AsyncGenerator<WorkflowHistoryEvent, void, void> {
    yield* iterateHistoryPages((options) => this.getWorkflowHistoryPage(workflowId, options), this.historyLimits);
  }

  async getWorkflowHistory(workflowId: string): Promise<WorkflowHistoryEvent[]> {
    const history: WorkflowHistoryEvent[] = [];
    for await (const event of this.iterateWorkflowHistory(workflowId)) history.push(event);
    return history;
  }

  async signalWorkflow<Args extends unknown[] = unknown[]>(
    workflowId: string,
    request: SignalWorkflowRequest<Args>,
    options: IdempotencyOptions = {},
  ): Promise<WorkflowHistoryEvent> {
    return this.openapi.signalWorkflow({ pathParameters: { workflowId }, body: request, headers: idempotencyHeaders(options) });
  }

  async signalWithStartWorkflow<WorkflowArgs extends unknown[] = unknown[], SignalArgs extends unknown[] = unknown[], R = unknown>(
    workflowId: string,
    request: SignalWithStartWorkflowRequest<WorkflowArgs, SignalArgs>,
    options: IdempotencyOptions = {},
  ): Promise<SignalWithStartWorkflowResponse<WorkflowArgs, R>> {
    if (!this.hasAgentRuntimeCredentials()) {
      throw new Error('postgrip-agent: signal-with-start can only run from a managed runtime; submit workflow.runtime to an agent pool');
    }
    return this.openapi.signalWithStartWorkflow({
      pathParameters: { workflowId },
      body: request,
      headers: idempotencyHeaders(options),
    }) as Promise<SignalWithStartWorkflowResponse<WorkflowArgs, R>>;
  }

  async cancelWorkflow(workflowId: string, request: CancelWorkflowRequest = {}): Promise<WorkflowHistoryEvent> {
    return this.openapi.cancelWorkflow({ pathParameters: { workflowId }, body: request });
  }

  async terminateWorkflow(workflowId: string, request: TerminateWorkflowRequest = {}): Promise<WorkflowHistoryEvent> {
    return this.openapi.terminateWorkflow({ pathParameters: { workflowId }, body: request });
  }

  async pollTask<P = unknown, R = unknown>(options: PollTaskOptions): Promise<Task<P, R> | undefined> {
    const response = await this.pollTaskResponse<P, R>(options);
    return response.task;
  }

  /** Polls for work while preserving agent directives such as shutdown. */
  async pollTaskResponse<P = unknown, R = unknown>(options: PollTaskOptions): Promise<PollTaskResponse<P, R>> {
    const agentId = options.agentId ?? options.workerId;
    if (!agentId) {
      throw new Error('agentId is required');
    }
    const query = new URLSearchParams({
      namespace: options.namespace ?? 'default',
      queue: options.queue,
      agent_id: agentId,
      wait_seconds: String(options.waitSeconds ?? 20),
    });
    if (options.taskTypes?.length) {
      query.set('task_types', options.taskTypes.join(','));
    }
    // The refresh is shared with concurrent callers, so an abort ends only this wait.
    options.signal?.throwIfAborted();
    await waitUnlessAborted(
      this.ensureAgentSession({ namespace: options.namespace ?? 'default', queue: options.queue, agentId }),
      options.signal,
    );
    const response = await this.openapi.pollAgentTask({
      query,
      signal: options.signal,
    }) as PollTaskResponse<P, R>;
    return response ?? {};
  }

  async heartbeatTask(taskId: string, agentId: string, event?: TaskEventInput): Promise<Task> {
    await this.ensureAgentSession({ agentId });
    return this.openapi.heartbeatAgentTask({
      pathParameters: { taskId },
      query: new URLSearchParams({ agent_id: agentId }),
      body: { event },
    });
  }

  async appendTaskEvent(taskId: string, agentId: string, event: TaskEventInput): Promise<TaskEvent> {
    await this.ensureAgentSession({ agentId });
    return this.openapi.appendAgentTaskEvent({
      pathParameters: { taskId },
      query: new URLSearchParams({ agent_id: agentId }),
      body: { event },
    });
  }

  async completeTask<R = unknown>(taskId: string, agentId: string, result: TaskResult<R>): Promise<Task> {
    await this.ensureAgentSession({ agentId });
    return this.openapi.completeAgentTask({
      pathParameters: { taskId },
      query: new URLSearchParams({ agent_id: agentId }),
      body: { result },
    });
  }

  async blockTask(taskId: string, agentId: string, reason?: string): Promise<Task> {
    await this.ensureAgentSession({ agentId });
    return this.openapi.blockAgentTask({
      pathParameters: { taskId },
      query: new URLSearchParams({ agent_id: agentId }),
      body: { reason },
    });
  }

  async failTask<R = unknown>(taskId: string, agentId: string, error: string, result?: TaskResult<R>): Promise<Task> {
    await this.ensureAgentSession({ agentId });
    return this.openapi.failAgentTask({
      pathParameters: { taskId },
      query: new URLSearchParams({ agent_id: agentId }),
      body: { error, result },
    });
  }

  private async refreshAgentSession(): Promise<void> {
    if (this.agentAuth.refreshToken) {
      const session = await this.openapi.refreshAgentSession({
        body: { refreshToken: this.agentAuth.refreshToken },
      }) as AgentSessionResponse;
      this.applyAgentSession(session);
      return;
    }
    throw new Error('postgrip-agent: managed runtime refresh token is required');
  }

  private applyAgentSession(session: AgentSessionResponse): void {
    this.configureAgentAuth({
      agentId: session.agentId,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      accessExpiresAt: session.accessExpiresAt,
    });
  }


  // --- sandbox platform ---------------------------------------------------
  //
  // These are management-lane endpoints: an agent access token is rejected on
  // all of them, so the connection needs `authToken`.

  async createSandbox(request: SandboxCreateRequest): Promise<Sandbox> {
    return this.openapi.createSandbox({ body: request });
  }

  async listSandboxes(): Promise<Sandbox[]> {
    // The endpoint returns an envelope, not a bare array.
    const response = await this.openapi.listSandboxes() as SandboxListResponse;
    return response?.sandboxes ?? [];
  }

  async getSandbox(sandboxId: string, signal?: AbortSignal): Promise<Sandbox> {
    return this.openapi.getSandbox({ pathParameters: { sandboxId }, signal });
  }

  async startSandbox(sandboxId: string): Promise<Sandbox> {
    return this.openapi.startSandbox({ pathParameters: { sandboxId } });
  }

  async stopSandbox(sandboxId: string): Promise<Sandbox> {
    return this.openapi.stopSandbox({ pathParameters: { sandboxId } });
  }

  async deleteSandbox(sandboxId: string): Promise<Sandbox> {
    return this.openapi.deleteSandbox({ pathParameters: { sandboxId } });
  }

  async createSandboxSession(
    sandboxId: string,
    request: CreateSandboxSessionRequest = {},
  ): Promise<CreateSandboxSessionResponse> {
    return this.openapi.createSandboxSession({ pathParameters: { sandboxId }, body: request });
  }

  /**
   * Uploads a gzipped tar archive and returns the workspace record whose `id`
   * goes in `SandboxCreateRequest.workspaceId`.
   *
   * The body is the raw archive — not multipart. Uploading identical bytes
   * twice returns the pre-existing record rather than creating a second one,
   * with its `expiresAt` renewed to 24 hours after this upload.
   */
  async uploadWorkspace(
    archive: BodyInit,
    metadata: { repositoryName?: string; revision?: string } = {},
  ): Promise<SandboxWorkspace> {
    const response = await sendWorkspaceArchive(
      { fetchImpl: this.fetchImpl, baseUrl: this.baseUrl, headers: this.headers, authToken: this.authToken },
      archive,
      metadata,
    );
    const responseBody = await readBoundedResponseBody(response, 'Agent', AGENT_MAX_RESPONSE_BYTES);
    if (!response.ok) {
      const operation = resolveOpenAPIOperation('uploadWorkspace');
      throw new AgentAPIError(apiErrorFields(response, responseBody, operation.method, operation.path, RETRY_AFTER_MAX_DELAY_MS));
    }
    try {
      return JSON.parse(responseBody) as SandboxWorkspace;
    } catch {
      const operation = resolveOpenAPIOperation('uploadWorkspace');
      throw decodeFailure(operation.method, operation.path, response.status);
    }
  }

  async listWorkspaces(): Promise<SandboxWorkspace[]> {
    const response = await this.openapi.listWorkspaces() as SandboxWorkspaceListResponse;
    return response?.workspaces ?? [];
  }

  async getWorkspace(workspaceId: string): Promise<SandboxWorkspace> {
    return this.openapi.getWorkspace({ pathParameters: { workspaceId } });
  }

  /** Deletes a workspace unless a live sandbox still references it. */
  async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.openapi.deleteWorkspace({ pathParameters: { workspaceId } });
  }

  /** Headers for a management-authenticated custom transport such as the sandbox relay. */
  managementHeaders(): Headers {
    const headers = new Headers(this.headers);
    if (this.authToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${this.authToken}`);
    }
    return headers;
  }

  /** Management Authorization header value, for compatibility with earlier relay adapters. */
  authorizationHeader(): string | undefined {
    return this.managementHeaders().get('Authorization') ?? undefined;
  }

  private async requestOpenAPI<
    I extends OpenAPIOperationId,
    T = OpenAPIResponseBody<I>,
  >(
    id: I,
    options: OpenAPIRequestOptions<I> = {} as OpenAPIRequestOptions<I>,
  ): Promise<T> {
    const query = encodeOpenAPIQuery(options.query);
    const operation = resolveOpenAPIOperation(
      id,
      options.pathParameters as Readonly<Record<string, string>> | undefined,
      query,
    );
    const poll = id === 'pollAgentTask';
    const response = await this.executor.exchange({
      operation,
      // A null body is sent as no body, as before.
      body: options.body ?? undefined,
      signal: options.signal,
      // The executor sends it only on operations that declare the header.
      idempotencyKey: (options.headers as Readonly<Record<string, string | undefined>> | undefined)?.['Idempotency-Key'],
      // Poll Gone is a terminal shutdown directive, and a long poll's server
      // hold counts against its lifetime, so it gets 30 seconds of headroom.
      acceptedStatuses: poll ? [410] : undefined,
      lifetimeMs: poll ? pollWaitSeconds(query) * 1_000 + 30_000 : undefined,
    });
    const terminalGone = response.status === 410;
    if (response.body === '') {
      if (terminalGone) {
        return { directive: { type: 'shutdown' } } as T;
      }
      return undefined as T;
    }
    try {
      const parsed = JSON.parse(response.body) as unknown;
      if (terminalGone) {
        const envelope = parsed != null && typeof parsed === 'object'
          ? { ...(parsed as Record<string, unknown>) }
          : {};
        const directive = envelope.directive != null && typeof envelope.directive === 'object'
          ? { ...(envelope.directive as Record<string, unknown>) }
          : {};
        envelope.directive = { ...directive, type: 'shutdown' };
        return envelope as T;
      }
      return parsed as T;
    } catch {
      if (terminalGone) {
        return { directive: { type: 'shutdown' } } as T;
      }
      throw decodeFailure(operation.method, operation.path, response.status);
    }
  }

  /**
   * The executor's credential hook for the delegated lanes: it refreshes the
   * session when needed before every attempt. The refresh is shared with
   * concurrent callers, so an abort ends only this wait.
   */
  private async delegatedAccessToken(signal: AbortSignal | undefined): Promise<string> {
    signal?.throwIfAborted();
    await waitUnlessAborted(this.ensureAgentSession(), signal);
    return this.agentAuth.accessToken ?? '';
  }

  /**
   * Applies the agent-task-v1 signature over the exact encoded body. Without an
   * injected signing key the request is sent unsigned, as before.
   */
  private async signAgentRequest(request: SignableRequest): Promise<void> {
    const signing = await this.loadAgentSigningKey();
    if (!signing) return;
    const ts = Math.floor(Date.now() / 1000);
    request.headers.set(HEADER_AGENT_SIGNATURE_TIMESTAMP, String(ts));
    request.headers.set(HEADER_AGENT_SIGNATURE_KEY_ID, signing.key.keyId);
    request.headers.set(HEADER_AGENT_SIGNATURE, await signing.module.signRequest(
      signing.key.privateKey,
      request.method,
      request.url.pathname,
      request.url.search.slice(1),
      ts,
      request.body,
    ));
  }

  private hasAgentRuntimeCredentials(): boolean {
    return Boolean(this.agentAuth.accessToken || this.agentAuth.refreshToken);
  }

  private async loadAgentSigningKey(): Promise<{
    module: AgentSigningModule;
    key: AgentSigningKey;
  } | undefined> {
    if (!this.agentSigningPrivateKey) return undefined;
    this.agentSigningModule ??= import('./_signing.js');
    const signingModule = await this.agentSigningModule;
    this.agentSigningKey ??= await signingModule.importSigningKeyFromBase64(this.agentSigningPrivateKey);
    return { module: signingModule, key: this.agentSigningKey };
  }
}

/**
 * A response that is not valid JSON. The body is server content, and a
 * `JSON.parse` error quotes it, so the error names only the request and keeps
 * no cause.
 */
function decodeFailure(method: string, path: string, status: number): Error {
  return new Error(`postgrip-agent: ${method} ${path} -> ${status} (parse failed)`);
}

/** The poll's `wait_seconds`, or the contract default when it is omitted or invalid. */
function pollWaitSeconds(query: URLSearchParams | undefined): number {
  const raw = query?.get('wait_seconds');
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_POLL_WAIT_SECONDS;
}

/** Stops waiting when `signal` aborts without cancelling the shared `work`. */
function waitUnlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    // The abort may have fired while `work` was being created, before this listener.
    if (signal.aborted) abort();
    work.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

function accessTokenIsFresh(expiresAt: string | undefined): boolean {
  if (!expiresAt) return false;
  const expiresAtMs = Date.parse(expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs > Date.now() + 30_000;
}

function normalizeAgentAuthOptions(options: AgentAuthOptions): AgentAuthOptions {
  const { workerId, ...canonical } = options;
  return {
    ...canonical,
    agentId: options.agentId ?? workerId,
  };
}

function idempotencyHeaders(options: IdempotencyOptions): { readonly 'Idempotency-Key'?: string } | undefined {
  return options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : undefined;
}

function runtimeOnlyTaskType(taskType: string): boolean {
  const normalized = taskType.trim();
  return normalized === 'timer'
    || normalized.startsWith('workflow:')
    || normalized.startsWith('activity:')
    || normalized.startsWith('query:')
    || normalized.startsWith('update:');
}
