import { SandboxClient } from './sandbox.js';
import { Connection, type IdempotencyOptions } from './connection.js';
import { TaskFailedError, TimeoutFailure } from './errors.js';
import { abortableDelay } from '../internal/polling.js';
import { describeWorkflowExecution, describeWorkflowTask, memoWithWorkflowUI } from './_workflow_models.js';
import { resolvePollIntervalMs } from './_poll_interval.js';
import { resolveWaitTimeoutMs } from './_wait_timeout.js';
import type {
  BackfillScheduleRequest,
  BackfillScheduleResponse,
  ContainerExecPayload,
  CreateScheduleRequest,
  PauseScheduleRequest,
  RetryPolicy,
  Schedule,
  ScheduleOverlapPolicy,
  ScheduleState,
  ShellExecPayload,
  Task,
  TaskEvent,
  TriggerScheduleRequest,
  TriggerScheduleResponse,
  UnpauseScheduleRequest,
  UpdateScheduleRequest,
  WorkflowExecution,
  WorkflowExecutionDescription,
  WorkflowFunction,
  WorkflowHistoryEvent,
  WorkflowRuntimePayload,
  WorkflowIdReusePolicy,
  WorkflowQueryDefinition,
  WorkflowQueryPayload,
  WorkflowSignalDefinition,
  WorkflowUpdateDefinition,
  WorkflowUpdatePayload,
  WorkflowPayload,
  WorkflowStartOptions,
  WorkflowUIMetadata,
} from './types.js';

export interface ClientOptions {
  connection: Connection;
}

export interface WatchEventsOptions {
  /**
   * Defaults to 1000 ms. Must be a positive number of milliseconds no greater
   * than 2_147_483_647; anything else throws a `TypeError` before polling.
   */
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export class Client {
  readonly workflow: WorkflowClient;
  readonly task: TaskClient;
  readonly schedule: ScheduleClient;
  readonly sandbox: SandboxClient;

  constructor(options: ClientOptions) {
    this.workflow = new WorkflowClient(options.connection);
    this.task = new TaskClient(options.connection);
    this.schedule = new ScheduleClient(options.connection);
    this.sandbox = new SandboxClient(options.connection);
  }
}

export class WorkflowClient {
  constructor(private readonly connection: Connection) {}

  async start<WF extends WorkflowFunction>(
    workflow: WF | string,
    options: WorkflowStartOptions<Parameters<WF>> = {},
  ): Promise<WorkflowHandle<Awaited<ReturnType<WF>>>> {
    const workflowType = typeof workflow === 'string' ? workflow : workflow.name;
    if (!workflowType) {
      throw new Error('workflow type is required');
    }
    const workflowId = options.workflowId ?? crypto.randomUUID();
    const namespace = options.namespace ?? 'default';
    const task = await this.connection.enqueueTask<WorkflowPayload<Parameters<WF>>, Awaited<ReturnType<WF>>>({
      namespace,
      queue: options.taskQueue,
      type: `workflow:${workflowType}`,
      payload: {
        namespace,
        workflowType,
        workflowId,
        workflowIdReusePolicy: options.workflowIdReusePolicy,
        runTimeoutMs: options.workflowRunTimeoutMs,
        retry: options.retry,
        memo: memoWithWorkflowUI(options.memo, options.ui),
        searchAttributes: options.searchAttributes,
        args: options.args ?? ([] as unknown as Parameters<WF>),
      },
      lease_timeout_seconds: options.leaseTimeoutSeconds,
    });
    return new WorkflowHandle(this.connection, task.id, workflowId, workflowType, task.payload?.runId);
  }

  async execute<WF extends WorkflowFunction>(
    workflow: WF | string,
    options: WorkflowStartOptions<Parameters<WF>> & { pollIntervalMs?: number; timeoutMs?: number } = {},
  ): Promise<Awaited<ReturnType<WF>>> {
    // Validate before starting: a workflow the call cannot wait for must not run.
    const pollIntervalMs = resolvePollIntervalMs(options.pollIntervalMs, 1000);
    const timeoutMs = resolveWaitTimeoutMs(options.timeoutMs);
    const handle = await this.start(workflow, options);
    return handle.result({ pollIntervalMs, timeoutMs });
  }

  /**
   * Signals the workflow's running execution, starting one first when none
   * runs. An `idempotencyKey` makes a resend after a lost answer return the
   * first request's result instead of signalling again or starting another
   * run (see {@link IdempotencyOptions}). It needs an explicit `workflowId`:
   * the ID generated without one differs on every call, so a resend would
   * target another workflow.
   */
  async signalWithStart<WF extends WorkflowFunction, SignalArgs extends unknown[] = unknown[]>(
    workflow: WF | string,
    options: WorkflowStartOptions<Parameters<WF>> & IdempotencyOptions & {
      signal: WorkflowSignalDefinition<SignalArgs> | string;
      signalArgs?: SignalArgs;
    },
  ): Promise<WorkflowHandle<Awaited<ReturnType<WF>>>> {
    const workflowType = typeof workflow === 'string' ? workflow : workflow.name;
    if (!workflowType) {
      throw new Error('workflow type is required');
    }
    if (options.idempotencyKey && !options.workflowId) {
      throw new Error('postgrip-agent: a signal-with-start with an idempotency key needs an explicit workflow ID, so that a resend targets the same workflow');
    }
    const workflowId = options.workflowId ?? crypto.randomUUID();
    const namespace = options.namespace ?? 'default';
    const signalName = typeof options.signal === 'string' ? options.signal : options.signal.name;
    const response = await this.connection.signalWithStartWorkflow<Parameters<WF>, SignalArgs, Awaited<ReturnType<WF>>>(workflowId, {
      namespace,
      queue: options.taskQueue,
      workflowType,
      workflowId,
      workflowIdReusePolicy: options.workflowIdReusePolicy,
      lease_timeout_seconds: options.leaseTimeoutSeconds,
      runTimeoutMs: options.workflowRunTimeoutMs,
      retry: options.retry,
      memo: memoWithWorkflowUI(options.memo, options.ui),
      searchAttributes: options.searchAttributes,
      args: options.args ?? ([] as unknown as Parameters<WF>),
      signal: {
        name: signalName,
        args: options.signalArgs ?? ([] as unknown as SignalArgs),
      },
    }, { idempotencyKey: options.idempotencyKey });
    return new WorkflowHandle(this.connection, response.task.id, response.workflow.id, response.workflow.type, response.workflow.run_id);
  }

  getHandle<R = unknown>(id: string, options: { workflowId?: string; runId?: string; taskId?: string; workflowType?: string } = {}): WorkflowHandle<R> {
    return new WorkflowHandle(
      this.connection,
      options.taskId ?? (options.workflowId ? id : undefined),
      options.workflowId ?? id,
      options.workflowType ?? 'unknown',
      options.runId,
    );
  }

  async list(options: {
    namespace?: string;
    workflowId?: string;
    runId?: string;
    taskQueue?: string;
    workflowType?: string;
    state?: WorkflowExecution['state'];
    query?: string;
    orderBy?: string;
    pageToken?: string;
    searchAttributes?: Record<string, string | number | boolean>;
    limit?: number;
    offset?: number;
  } = {}): Promise<Array<WorkflowExecutionDescription>> {
    const workflows = await this.connection.listWorkflows({
      namespace: options.namespace,
      id: options.workflowId,
      runId: options.runId,
      queue: options.taskQueue,
      type: options.workflowType,
      state: options.state,
      query: options.query,
      orderBy: options.orderBy,
      pageToken: options.pageToken,
      searchAttributes: options.searchAttributes,
      limit: options.limit,
      offset: options.offset,
    });
    return workflows
      .map((workflow) => describeWorkflowExecution(workflow));
  }

  async count(options: {
    namespace?: string;
    workflowId?: string;
    runId?: string;
    taskQueue?: string;
    workflowType?: string;
    state?: WorkflowExecution['state'];
    query?: string;
    searchAttributes?: Record<string, string | number | boolean>;
  } = {}): Promise<number> {
    const response = await this.connection.countWorkflows({
      namespace: options.namespace,
      id: options.workflowId,
      runId: options.runId,
      queue: options.taskQueue,
      type: options.workflowType,
      state: options.state,
      query: options.query,
      searchAttributes: options.searchAttributes,
    });
    return response.count;
  }
}

export class WorkflowHandle<R = unknown> {
  private resolvedTaskId: string | undefined;
  private resolvedWorkflowId: string;
  private resolvedWorkflowType: string;
  private resolvedRunId: string | undefined;

  constructor(
    private readonly connection: Connection,
    taskId: string | undefined,
    readonly workflowId: string,
    readonly workflowType: string,
    readonly runId?: string,
  ) {
    this.resolvedTaskId = taskId;
    this.resolvedWorkflowId = workflowId;
    this.resolvedWorkflowType = workflowType;
    this.resolvedRunId = runId;
  }

  get taskId(): string {
    return this.resolvedTaskId ?? this.resolvedWorkflowId;
  }

  async describe(): Promise<WorkflowExecutionDescription<R>> {
    const workflow = await this.resolveWorkflow().catch(async () => undefined);
    if (workflow) {
      return describeWorkflowExecution(workflow);
    }
    return describeWorkflowTask(await this.connection.getTask<WorkflowPayload, R>(this.taskId));
  }

  async result(options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<R> {
    const pollIntervalMs = resolvePollIntervalMs(options.pollIntervalMs, 1000);
    const timeoutMs = resolveWaitTimeoutMs(options.timeoutMs);
    const started = Date.now();
    let taskId = await this.resolveTaskId();
    for (;;) {
      const task = await this.connection.getTask<WorkflowPayload, R>(taskId);
      if (task.state === 'succeeded') {
        if (task.result?.continue_as_new?.task_id) {
          taskId = task.result.continue_as_new.task_id;
          this.resolvedTaskId = taskId;
          continue;
        }
        return task.result?.value as R;
      }
      if (task.state === 'failed') {
        const workflow = await this.resolveWorkflow().catch(async () => undefined);
        if (workflow && workflow.state === 'running' && workflow.task_id !== taskId) {
          taskId = workflow.task_id;
          this.resolvedTaskId = taskId;
          continue;
        }
        if (workflow && workflow.state === 'succeeded') {
          return workflow.result?.value as R;
        }
        throw new TaskFailedError(task.id, task.error ?? 'workflow failed');
      }
      if (timeoutMs != null && Date.now() - started > timeoutMs) {
        throw new TimeoutFailure(`workflow ${this.resolvedWorkflowId} timed out`);
      }
      await delay(pollIntervalMs);
    }
  }

  async events(): Promise<TaskEvent[]> {
    return this.connection.getTaskEvents(await this.resolveTaskId());
  }

  async *watchEvents(options: WatchEventsOptions = {}): AsyncGenerator<TaskEvent, void, void> {
    // Validate before resolving the task, which may itself be a request.
    resolvePollIntervalMs(options.pollIntervalMs, 1000);
    let taskId: string;
    try {
      taskId = await this.resolveTaskId(options.signal);
    } catch (error) {
      if (isAbortFrom(error, options.signal)) return;
      throw error;
    }
    yield* watchTaskEvents(this.connection, taskId, options);
  }

  async history(): Promise<WorkflowHistoryEvent[]> {
    return this.connection.getWorkflowHistory(await this.resolveWorkflowRunOrId());
  }

  async signal<Args extends unknown[]>(definition: WorkflowSignalDefinition<Args> | string, ...args: Args): Promise<void> {
    const name = typeof definition === 'string' ? definition : definition.name;
    await this.connection.signalWorkflow(await this.resolveWorkflowRunOrId(), { name, args });
  }

  async cancel(reason?: string): Promise<void> {
    await this.connection.cancelWorkflow(await this.resolveWorkflowRunOrId(), { reason });
  }

  async terminate(reason?: string): Promise<void> {
    await this.connection.terminateWorkflow(await this.resolveWorkflowRunOrId(), { reason });
  }

  async query<R = unknown, Args extends unknown[] = unknown[]>(definition: WorkflowQueryDefinition<R, Args> | string, ...args: Args): Promise<R> {
    const name = typeof definition === 'string' ? definition : definition.name;
    const description = await this.describe();
    const workflowType = await this.resolveWorkflowType();
    const task = await this.connection.enqueueTask<WorkflowQueryPayload<Args>, R>({
      queue: description.taskQueue,
      namespace: description.namespace,
      type: `query:${workflowType}`,
      payload: {
        workflowId: await this.resolveWorkflowId(),
        workflowRunId: description.runId,
        workflowType,
        queryName: name,
        args,
      },
    });
    for (;;) {
      const current = await this.connection.getTask<WorkflowQueryPayload<Args>, R>(task.id);
      if (current.state === 'succeeded') return current.result?.value as R;
      if (current.state === 'failed') {
        throw new TaskFailedError(current.id, current.error ?? 'workflow query failed');
      }
      await delay(50);
    }
  }

  async executeUpdate<R = unknown, Args extends unknown[] = unknown[]>(definition: WorkflowUpdateDefinition<R, Args> | string, ...args: Args): Promise<R> {
    const handle = await this.startUpdate(definition, ...args);
    return handle.result();
  }

  async startUpdate<R = unknown, Args extends unknown[] = unknown[]>(
    definition: WorkflowUpdateDefinition<R, Args> | string,
    ...args: Args
  ): Promise<WorkflowUpdateHandle<R>> {
    const name = typeof definition === 'string' ? definition : definition.name;
    const description = await this.describe();
    const workflowType = await this.resolveWorkflowType();
    const task = await this.connection.enqueueTask<WorkflowUpdatePayload<Args>, R>({
      queue: description.taskQueue,
      namespace: description.namespace,
      type: `update:${workflowType}`,
      payload: {
        workflowId: await this.resolveWorkflowId(),
        workflowRunId: description.runId,
        workflowType,
        updateName: name,
        args,
      },
    });
    return new WorkflowUpdateHandle(this.connection, task.id);
  }

  private async resolveTaskId(signal?: AbortSignal): Promise<string> {
    if (this.resolvedTaskId) {
      return this.resolvedTaskId;
    }
    const workflow = await this.resolveWorkflow(signal).catch(async () => undefined);
    if (workflow) {
      return workflow.task_id;
    }
    signal?.throwIfAborted();
    const task = await this.connection.getTask<WorkflowPayload, R>(this.taskId, { signal });
    this.resolvedTaskId = task.id;
    this.resolvedWorkflowId = task.payload?.workflowId ?? task.id;
    this.resolvedRunId = task.payload?.runId ?? this.resolvedRunId;
    this.resolvedWorkflowType = task.payload?.workflowType ?? task.type.replace(/^workflow:/, '');
    return task.id;
  }

  private async resolveWorkflow(signal?: AbortSignal): Promise<WorkflowExecution<R>> {
    const workflow = await this.connection.getWorkflow<R>(this.resolvedRunId ?? this.resolvedWorkflowId, { signal });
    this.resolvedTaskId = workflow.task_id;
    this.resolvedWorkflowId = workflow.id;
    this.resolvedRunId = workflow.run_id;
    this.resolvedWorkflowType = workflow.type;
    return workflow;
  }

  private async resolveWorkflowType(): Promise<string> {
    if (this.resolvedWorkflowType !== 'unknown') {
      return this.resolvedWorkflowType;
    }
    const workflow = await this.resolveWorkflow();
    return workflow.type;
  }

  private async resolveWorkflowId(): Promise<string> {
    if (this.resolvedWorkflowId !== this.taskId) {
      return this.resolvedWorkflowId;
    }
    await this.resolveTaskId();
    return this.resolvedWorkflowId;
  }

  private async resolveWorkflowRunOrId(): Promise<string> {
    if (this.resolvedRunId) {
      return this.resolvedRunId;
    }
    await this.resolveWorkflow();
    return this.resolvedRunId ?? this.resolvedWorkflowId;
  }
}

export class WorkflowUpdateHandle<R = unknown> {
  constructor(
    private readonly connection: Connection,
    readonly updateId: string,
  ) {}

  async result(options: { pollIntervalMs?: number; timeoutMs?: number } = {}): Promise<R> {
    const pollIntervalMs = resolvePollIntervalMs(options.pollIntervalMs, 50);
    const timeoutMs = resolveWaitTimeoutMs(options.timeoutMs);
    const started = Date.now();
    for (;;) {
      const current = await this.connection.getTask<WorkflowUpdatePayload, R>(this.updateId);
      if (current.state === 'succeeded') return current.result?.value as R;
      if (current.state === 'failed') {
        throw new TaskFailedError(current.id, current.error ?? 'workflow update failed');
      }
      if (timeoutMs != null && Date.now() - started > timeoutMs) {
        throw new TimeoutFailure(`workflow update ${this.updateId} timed out`);
      }
      await delay(pollIntervalMs);
    }
  }

  async events(): Promise<TaskEvent[]> {
    return this.connection.getTaskEvents(this.updateId);
  }

  async *watchEvents(options: WatchEventsOptions = {}): AsyncGenerator<TaskEvent, void, void> {
    yield* watchTaskEvents(this.connection, this.updateId, options);
  }
}

export class TaskClient {
  constructor(private readonly connection: Connection) {}

  /**
   * Sends a task. An `idempotencyKey` makes a resend after a lost answer return
   * the first task instead of enqueueing another (see {@link IdempotencyOptions}).
   */
  async enqueue<P = unknown, R = unknown>(input: {
    type: string;
    namespace?: string;
    queue?: string;
    payload?: P;
    leaseTimeoutSeconds?: number;
  } & IdempotencyOptions): Promise<Task<P, R>> {
    return this.connection.enqueueTask<P, R>({
      type: input.type,
      namespace: input.namespace,
      queue: input.queue,
      payload: input.payload,
      lease_timeout_seconds: input.leaseTimeoutSeconds,
    }, { idempotencyKey: input.idempotencyKey });
  }

  /** Ends a task that has not finished; see {@link Connection.cancelTask}. */
  async cancel<P = unknown, R = unknown>(taskId: string, reason?: string): Promise<Task<P, R>> {
    return this.connection.cancelTask<P, R>(taskId, { reason });
  }

  async shellExec(input: { queue?: string } & ShellExecPayload): Promise<Task<ShellExecPayload>> {
    const { queue, ...payload } = input;
    return this.enqueue({ type: 'shell.exec', queue, payload });
  }

  /**
   * Enqueue a `container.exec` task. The Go agent will launch a per-task
   * container from `input.image` via its docker CLI and stream stdout /
   * stderr back as task events. Requires the agent to be on the docker
   * socket proxy network (DOCKER_HOST set on the agent process).
   *
   * Mirrors {@link shellExec}: pass the payload fields plus an optional
   * `queue`, get back the enqueued task.
   */
  async containerExec(input: { queue?: string } & ContainerExecPayload): Promise<Task<ContainerExecPayload>> {
    const { queue, ...payload } = input;
    return this.enqueue({ type: 'container.exec', queue, payload });
  }

  async workflowRuntime(input: {
    namespace?: string;
    queue?: string;
    runtimeQueue?: string;
    runtimeNamespace?: string;
    leaseTimeoutSeconds?: number;
  } & Omit<WorkflowRuntimePayload, 'queue' | 'namespace'>): Promise<Task<WorkflowRuntimePayload>> {
    const {
      namespace,
      queue,
      runtimeQueue,
      runtimeNamespace,
      leaseTimeoutSeconds,
      ...payload
    } = input;
    const isolatedRuntimeQueue = runtimeQueue ?? `postgrip-runtime-${crypto.randomUUID()}`;
    return this.enqueue({
      type: 'workflow.runtime',
      namespace,
      queue,
      leaseTimeoutSeconds,
      payload: {
        ...payload,
        namespace: runtimeNamespace,
        queue: isolatedRuntimeQueue,
      },
    });
  }

  async noop(queue?: string): Promise<Task> {
    return this.enqueue({ type: 'noop', queue });
  }

  async events(taskId: string): Promise<TaskEvent[]> {
    return this.connection.getTaskEvents(taskId);
  }

  async *watchEvents(taskId: string, options: WatchEventsOptions = {}): AsyncGenerator<TaskEvent, void, void> {
    yield* watchTaskEvents(this.connection, taskId, options);
  }
}

export class ScheduleClient {
  constructor(private readonly connection: Connection) {}

  async create<Args extends unknown[] = unknown[]>(input: CreateScheduleRequest<Args>): Promise<Schedule<Args>> {
    return this.connection.createSchedule(input);
  }

  async createWorkflowSchedule<WF extends WorkflowFunction>(input: {
    scheduleId?: string;
    namespace?: string;
    workflow: WF | string;
    taskQueue?: string;
    args?: Parameters<WF>;
    intervalSeconds?: number;
    cron?: string;
    calendar?: {
      minute?: number[];
      hour?: number[];
      day_of_month?: number[];
      month?: number[];
      day_of_week?: number[];
    };
    timezone?: string;
    jitterSeconds?: number;
    catchUpWindowSeconds?: number;
    missedRunPolicy?: 'catch_up' | 'skip';
    startAt?: Date | string;
    workflowId?: string;
    workflowIdReusePolicy?: WorkflowIdReusePolicy;
    overlapPolicy?: ScheduleOverlapPolicy;
    workflowRunTimeoutMs?: number;
    retry?: RetryPolicy;
    memo?: Record<string, unknown>;
    searchAttributes?: Record<string, unknown>;
    ui?: WorkflowUIMetadata;
  }): Promise<Schedule<Parameters<WF>>> {
    const workflowType = typeof input.workflow === 'string' ? input.workflow : input.workflow.name;
    if (!workflowType) {
      throw new Error('workflow type is required');
    }
    return this.create({
      id: input.scheduleId,
      namespace: input.namespace,
      overlap_policy: input.overlapPolicy,
      spec: {
        interval_seconds: input.intervalSeconds,
        cron: input.cron,
        calendar: input.calendar,
        timezone: input.timezone,
        jitter_seconds: input.jitterSeconds,
        catch_up_window_seconds: input.catchUpWindowSeconds,
        missed_run_policy: input.missedRunPolicy,
        start_at: input.startAt instanceof Date ? input.startAt.toISOString() : input.startAt,
      },
      action: {
        namespace: input.namespace,
        queue: input.taskQueue,
        workflowType,
        workflowId: input.workflowId,
        workflowIdReusePolicy: input.workflowIdReusePolicy,
        runTimeoutMs: input.workflowRunTimeoutMs,
        retry: input.retry,
        memo: memoWithWorkflowUI(input.memo, input.ui),
        searchAttributes: input.searchAttributes,
        args: input.args,
      },
    });
  }

  async list<Args extends unknown[] = unknown[]>(options: {
    namespace?: string;
    state?: ScheduleState;
    limit?: number;
    offset?: number;
  } = {}): Promise<Array<Schedule<Args>>> {
    return this.connection.listSchedules(options);
  }

  async get<Args extends unknown[] = unknown[]>(scheduleId: string): Promise<Schedule<Args>> {
    return this.connection.getSchedule(scheduleId);
  }

  async update<Args extends unknown[] = unknown[]>(scheduleId: string, input: UpdateScheduleRequest<Args>): Promise<Schedule<Args>> {
    return this.connection.updateSchedule(scheduleId, input);
  }

  async delete<Args extends unknown[] = unknown[]>(scheduleId: string): Promise<Schedule<Args>> {
    return this.connection.deleteSchedule(scheduleId);
  }

  async pause<Args extends unknown[] = unknown[]>(scheduleId: string, request: PauseScheduleRequest = {}): Promise<Schedule<Args>> {
    return this.connection.pauseSchedule(scheduleId, request);
  }

  async unpause<Args extends unknown[] = unknown[]>(scheduleId: string, request: UnpauseScheduleRequest = {}): Promise<Schedule<Args>> {
    return this.connection.unpauseSchedule(scheduleId, request);
  }

  async trigger<Args extends unknown[] = unknown[], R = unknown>(
    scheduleId: string,
    request: TriggerScheduleRequest = {},
  ): Promise<TriggerScheduleResponse<Args, R>> {
    return this.connection.triggerSchedule(scheduleId, request);
  }

  async backfill<Args extends unknown[] = unknown[], R = unknown>(
    scheduleId: string,
    request: BackfillScheduleRequest,
  ): Promise<BackfillScheduleResponse<Args, R>> {
    return this.connection.backfillSchedule(scheduleId, request);
  }
}

async function* watchTaskEvents(
  connection: Connection,
  taskId: string,
  options: WatchEventsOptions,
): AsyncGenerator<TaskEvent, void, void> {
  const { signal } = options;
  const pollIntervalMs = resolvePollIntervalMs(options.pollIntervalMs, 1000);
  const seen = new Set<string>();
  try {
    while (!signal?.aborted) {
      const events = await connection.getTaskEvents(taskId, { signal });
      for (const event of events) {
        if (signal?.aborted) return;
        if (!seen.has(event.id)) {
          seen.add(event.id);
          yield event;
        }
      }
      const task = await connection.getTask(taskId, { signal });
      if (task.state === 'succeeded' || task.state === 'failed') {
        return;
      }
      await abortableDelay(pollIntervalMs, signal);
    }
  } catch (error) {
    // The caller's abort ends the watch as the loop check does; other failures propagate.
    if (isAbortFrom(error, signal)) return;
    throw error;
  }
}

/** Whether `error` is the rejection caused by aborting `signal`, not an unrelated failure. */
function isAbortFrom(error: unknown, signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  return error === signal.reason || (error instanceof Error && error.name === 'AbortError');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
