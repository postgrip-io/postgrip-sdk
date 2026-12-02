import { activityTimeoutMs, leaseRenewalIntervalMs } from './_lease.js';
import { resolvePollIntervalMs } from './_poll_interval.js';
import { DeterminismError, ownershipCandidates, WorkflowReplay, type CommandOwners } from './_replay.js';
import { sanitizeTaskErrorText, taskFailureReport } from './_task_error.js';
import { runInActivityRuntime } from './activity.js';
import { Connection } from './connection.js';
import {
  AgentAPIError,
  ApplicationFailure,
  CancelledFailure,
  HistoryLimitError,
  ignoreTerminalTaskMutation,
  isTerminalTaskMutation,
} from './errors.js';
import { ContinueAsNewCommand, runInWorkflowRuntime, validateWorkflowSandbox, withTimeout } from './workflow.js';
import type {
  ActivityInvocationPayload,
  ActivityOptions,
  ActivityRegistry,
  CancellationScopeType,
  ChildWorkflowOptions,
  Task,
  TaskResult,
  TimerPayload,
  WorkflowHistoryEvent,
  WorkflowPayload,
  WorkflowQueryPayload,
  WorkflowRegistry,
  WorkflowUpdatePayload,
} from './types.js';

export interface AgentOptions {
  connection: Connection;
  namespace?: string;
  taskQueue?: string;
  workflows: WorkflowRegistry;
  activities?: ActivityRegistry;
  identity?: string;
  name?: string;
  host?: string;
  /**
   * Wait after an empty or failed poll, defaulting to 1000 ms. Must be a
   * positive number of milliseconds no greater than 2_147_483_647; anything
   * else makes `Agent.create` throw a `TypeError`.
   */
  pollIntervalMs?: number;
  maxConcurrentTaskExecutions?: number;
  maxConcurrentTasks?: number;
}

export interface AgentShutdownOptions {
  timeoutMs?: number;
}

const WORKFLOW_RUNTIME_TASK_TYPES = ['workflow:', 'activity:', 'query:', 'update:'];

export class Agent {
  private readonly connection: Connection;
  private readonly namespace: string;
  private readonly taskQueue: string;
  private readonly workflows: WorkflowRegistry;
  private readonly activities: ActivityRegistry;
  private readonly identity: string;
  private readonly pollIntervalMs: number;
  private readonly maxConcurrentTasks: number;
  private readonly inFlightTasks = new Set<Promise<void>>();
  /** Per-invocation chain that schedules new commands one at a time, in call order. */
  private readonly commandQueues = new WeakMap<WorkflowReplay, Promise<unknown>>();
  /** Per-invocation lease signal, aborted once the Agent no longer owns the workflow task. */
  private readonly leases = new WeakMap<WorkflowReplay, AbortSignal>();
  private runController: AbortController | undefined;

  private constructor(options: AgentOptions) {
    this.connection = options.connection;
    this.pollIntervalMs = resolvePollIntervalMs(options.pollIntervalMs, 1000);
    this.namespace = options.namespace ?? process.env.POSTGRIP_AGENT_NAMESPACE ?? 'default';
    const taskQueue = options.taskQueue ?? process.env.POSTGRIP_AGENT_TASK_QUEUE;
    if (!taskQueue) {
      throw new Error('taskQueue is required');
    }
    this.taskQueue = taskQueue;
    this.workflows = options.workflows;
    this.activities = options.activities ?? {};
    const managedRuntime = process.env.POSTGRIP_AGENT_MANAGED_RUNTIME === 'true';
    if (!managedRuntime) {
      throw new Error('postgrip-agent: Agent workers must be launched by a PostGrip host agent as managed workflow runtimes; submit workflow.runtime work to an agent pool instead');
    }
    this.identity = options.identity ?? process.env.POSTGRIP_AGENT_ID ?? `ts-agent-${crypto.randomUUID()}`;
    this.maxConcurrentTasks = Math.max(1, options.maxConcurrentTaskExecutions ?? options.maxConcurrentTasks ?? 4);
    this.connection.configureAgentAuth?.({
      agentId: this.identity,
      name: options.name,
      host: options.host,
      namespace: this.namespace,
      queue: this.taskQueue,
      accessToken: process.env.POSTGRIP_AGENT_ACCESS_TOKEN,
      refreshToken: process.env.POSTGRIP_AGENT_REFRESH_TOKEN,
      accessExpiresAt: process.env.POSTGRIP_AGENT_ACCESS_EXPIRES_AT,
      signingPrivateKey: process.env.POSTGRIP_AGENT_SIGNING_PRIVATE_KEY,
    });
  }

  static async create(options: AgentOptions): Promise<Agent> {
    // Reject an invalid option before the health request, not after it.
    resolvePollIntervalMs(options.pollIntervalMs, 1000);
    await options.connection.health();
    return new Agent(options);
  }

  async run(options: { signal?: AbortSignal } = {}): Promise<void> {
    const controller = new AbortController();
    const stop = () => controller.abort();
    options.signal?.addEventListener('abort', stop, { once: true });
    this.runController = controller;
    try {
      await Promise.all(
        Array.from({ length: this.maxConcurrentTasks }, () => this.pollLoop({ signal: controller.signal })),
      );
    } finally {
      if (this.runController === controller) {
        this.runController = undefined;
      }
      options.signal?.removeEventListener('abort', stop);
    }
  }

  async shutdown(options: AgentShutdownOptions = {}): Promise<void> {
    this.runController?.abort();
    const drained = Promise.allSettled([...this.inFlightTasks]).then(() => undefined);
    if (options.timeoutMs == null || options.timeoutMs < 0) {
      await drained;
      return;
    }
    await Promise.race([
      drained,
      delay(options.timeoutMs),
    ]);
  }

  private async pollLoop(options: { signal?: AbortSignal } = {}): Promise<void> {
    while (!options.signal?.aborted) {
      let task: Task<WorkflowPayload | ActivityInvocationPayload | WorkflowQueryPayload | WorkflowUpdatePayload> | undefined;
      try {
        const response = await this.connection.pollTaskResponse<WorkflowPayload | ActivityInvocationPayload | WorkflowQueryPayload | WorkflowUpdatePayload>({
          namespace: this.namespace,
          queue: this.taskQueue,
          agentId: this.identity,
          waitSeconds: 20,
          taskTypes: WORKFLOW_RUNTIME_TASK_TYPES,
          signal: options.signal,
        });
        if (response.directive?.type === 'shutdown') {
          this.runController?.abort();
          return;
        }
        task = response.task;
      } catch (err) {
        if (options.signal?.aborted) return;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`postgrip-agent: poll failed: ${message}`);
        await delay(this.pollIntervalMs, options.signal);
        continue;
      }
      if (options.signal?.aborted) return;
      if (!task) {
        await delay(this.pollIntervalMs, options.signal);
        continue;
      }
      const execution = this.executeTask(task);
      this.inFlightTasks.add(execution);
      try {
        await execution;
      } finally {
        this.inFlightTasks.delete(execution);
      }
    }
  }

  async runUntil<T>(promise: Promise<T>, options: { signal?: AbortSignal } = {}): Promise<T> {
    const controller = new AbortController();
    const stop = () => controller.abort();
    options.signal?.addEventListener('abort', stop, { once: true });
    const runPromise = this.run({ signal: controller.signal }).catch((err) => {
      if (!controller.signal.aborted) throw err;
    });
    try {
      return await promise;
    } finally {
      controller.abort();
      await runPromise;
      options.signal?.removeEventListener('abort', stop);
    }
  }

  private async executeTask(task: Task<WorkflowPayload | ActivityInvocationPayload | WorkflowQueryPayload | WorkflowUpdatePayload>): Promise<void> {
    if (task.type.startsWith('activity:')) {
      await this.withLeaseRenewal(task as Task<ActivityInvocationPayload>, (lease) => this.executeActivityTask(task as Task<ActivityInvocationPayload>, lease));
      return;
    }
    if (task.type.startsWith('query:')) {
      await this.executeQueryTask(task as Task<WorkflowQueryPayload>);
      return;
    }
    if (task.type.startsWith('update:')) {
      await this.executeUpdateTask(task as Task<WorkflowUpdatePayload>);
      return;
    }
    await this.executeWorkflowTask(task as Task<WorkflowPayload>);
  }

  private async executeWorkflowTask(task: Task<WorkflowPayload>): Promise<void> {
    await this.withLeaseRenewal(task, (lease) => this.executeWorkflowTaskLeased(task, lease.signal));
  }

  private async executeWorkflowTaskLeased(task: Task<WorkflowPayload>, lease: AbortSignal): Promise<void> {
    const startedAt = new Date().toISOString();
    let replay: WorkflowReplay | undefined;
    try {
      if (!task.type.startsWith('workflow:')) {
        throw ApplicationFailure.nonRetryable(`unsupported TypeScript task type ${task.type}`, 'UnsupportedTaskType', task.type);
      }
      const workflowType = task.payload?.workflowType ?? task.type.replace(/^workflow:/, '');
      const workflow = this.workflows[workflowType];
      if (!workflow) {
        throw ApplicationFailure.nonRetryable(`workflow ${workflowType} is not registered`, 'WorkflowNotRegistered', workflowType);
      }
      validateWorkflowSandbox(workflow);
      const workflowId = task.payload?.workflowId ?? task.id;
      const workflowRunId = task.payload?.runId ?? workflowId;
      const history = await this.workflowHistory(workflowRunId);
      const workflowReplay = new WorkflowReplay(history, await this.readCommandOwners(history), task.created_at);
      replay = workflowReplay;
      this.leases.set(workflowReplay, lease);
      const handlers = new WorkflowHandlers(workflowReplay, (message, cancellationScope) => new WorkflowBlocked(message, cancellationScope));
      // Preparation reads can outlast the lease; never start work it lost.
      if (lease.aborted) return;
      await this.emit(task.id, 'started', 'workflow', `started workflow ${workflowType}`, { workflowType });
      if (lease.aborted) return;
      let value: unknown;
      try {
        value = await runInWorkflowRuntime({
          workflowId,
          workflowRunId,
          taskQueue: task.queue,
          workflowType,
          executeActivity: (name, args, options) => this.executeActivityCommand(task, workflowReplay, handlers, name, args, options),
          executeChild: (name, args, options) => this.executeChildWorkflowCommand(task, workflowReplay, handlers, name, args, options),
          continueAsNew: (name, args, options) => {
            throw new ContinueAsNewCommand(name, args, options);
          },
          sleep: (ms, cancellationScope) => this.executeTimerCommand(task, workflowReplay, handlers, ms, cancellationScope),
          condition: (predicate, timeoutMs, cancellationScope) => this.executeConditionCommand(task, workflowReplay, handlers, predicate, timeoutMs, cancellationScope),
          beforeCondition: () => handlers.applyUpdates(false),
          cancellationRequested: () => workflowReplay.isCancellationRequested(),
          now: () => workflowReplay.now(),
          setSignalHandler: (name, handler) => handlers.setSignalHandler(name, handler),
          setQueryHandler: (name, handler) => handlers.setQueryHandler(name, handler),
          setUpdateHandler: (name, handler) => handlers.setUpdateHandler(name, handler),
          emit: async (event) => {
            throwIfLeaseLost(lease);
            await this.emit(task.id, event.kind ?? 'progress', event.stage, event.message, event.details);
          },
        }, () => workflow(...(task.payload?.args ?? [])));
      } finally {
        // Every command this invocation started must settle before the task is
        // completed, blocked, continued or failed, or a wake-up could redeliver
        // it against an incomplete history prefix.
        await this.drainCommands(workflowReplay);
      }
      // A task whose lease is lost belongs to the server or another Agent.
      if (lease.aborted) return;
      // A completing workflow must have replayed every command it recorded.
      replayCommand(() => workflowReplay.checkBodyConsumed());
      throwIfNondeterministic(workflowReplay);
      const result: TaskResult = {
        value,
        message: 'workflow completed',
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      };
      await this.emit(task.id, 'completed', 'workflow', `completed workflow ${workflowType}`);
      if (lease.aborted) return;
      await this.connection.completeTask(task.id, this.identity, result).catch(ignoreTerminalTaskMutation);
    } catch (thrown) {
      if (lease.aborted) return;
      // Nondeterminism is sticky: a recorded violation fails the task even when
      // workflow code caught it and then suspended, continued or raised.
      if (thrown instanceof ContinueAsNewCommand) {
        // Continuing as new is a completion too; a leftover is recorded below.
        try {
          replay?.checkBodyConsumed();
        } catch {
          // The recorded determinism error takes precedence below.
        }
      }
      let err = replay?.determinismError ? determinismViolation(replay.determinismError.message) : thrown;
      // Promise.all may surface an earlier cancellable suspension while a
      // sibling consumes the final pre-cancellation command. Resolve that race
      // after command drain, but keep shielded cleanup suspended until it ends.
      if (err instanceof WorkflowBlocked && err.cancellationScope !== 'non_cancellable' && replay?.isCancellationRequested()) {
        err = new CancelledFailure(replay.cancellationReason());
      }
      if (err instanceof WorkflowBlocked) {
        await this.connection.blockTask(task.id, this.identity, sanitizeTaskErrorText(err.message)).catch(ignoreTerminalTaskMutation);
        return;
      }
      if (err instanceof ContinueAsNewCommand) {
        await this.completeWorkflowAsContinued(task, err, startedAt, lease);
        return;
      }
      const { message, failure } = taskFailureReport(err);
      if (err instanceof CancelledFailure) {
        await this.emit(task.id, 'failed', 'workflow', message).catch(() => undefined);
        if (lease.aborted) return;
        await this.connection.failTask(task.id, this.identity, message, {
          message,
          failure,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
        }).catch(ignoreTerminalTaskMutation);
        return;
      }
      await this.emit(task.id, 'failed', 'workflow', message).catch(() => undefined);
      if (lease.aborted) return;
      await this.connection.failTask(task.id, this.identity, message, {
        failure,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      }).catch(ignoreTerminalTaskMutation);
    }
  }

  private async executeQueryTask(task: Task<WorkflowQueryPayload>): Promise<void> {
    await this.withLeaseRenewal(task, (lease) => this.executeHandlerTaskLeased(task, 'query', lease.signal));
  }

  private async executeUpdateTask(task: Task<WorkflowUpdatePayload>): Promise<void> {
    await this.withLeaseRenewal(task, (lease) => this.executeHandlerTaskLeased(task, 'update', lease.signal));
  }

  private async executeHandlerTaskLeased(
    task: Task<WorkflowQueryPayload | WorkflowUpdatePayload>,
    kind: 'query' | 'update',
    lease: AbortSignal,
  ): Promise<void> {
    const startedAt = new Date().toISOString();
    const payload = task.payload;
    const name = kind === 'query'
      ? (payload as WorkflowQueryPayload | undefined)?.queryName
      : (payload as WorkflowUpdatePayload | undefined)?.updateName;
    const invalidCode = kind === 'query' ? 'InvalidWorkflowQueryPayload' : 'InvalidWorkflowUpdatePayload';
    const missingCode = kind === 'query' ? 'QueryNotRegistered' : 'UpdateNotRegistered';
    try {
      if (!payload?.workflowId || !payload.workflowType || !name) {
        throw ApplicationFailure.nonRetryable(`invalid workflow ${kind} payload`, invalidCode);
      }
      const workflow = this.workflows[payload.workflowType];
      if (!workflow) {
        throw ApplicationFailure.nonRetryable(`workflow ${payload.workflowType} is not registered`, 'WorkflowNotRegistered', payload.workflowType);
      }
      validateWorkflowSandbox(workflow);
      const sourceWorkflow = await this.connection.getWorkflow(payload.workflowRunId ?? payload.workflowId);
      const sourceTask = await this.connection.getTask<WorkflowPayload>(sourceWorkflow.task_id);
      const history = await this.workflowHistory(payload.workflowRunId ?? payload.workflowId);
      const replay = new WorkflowReplay(history, await this.readCommandOwners(history), sourceTask.created_at);
      const handlers = new WorkflowHandlers(replay, (message) => new WorkflowQueryReady(message));
      if (lease.aborted) return;
      await this.emit(task.id, 'started', kind, `started ${kind} ${name}`, { workflowType: payload.workflowType });
      if (lease.aborted) return;
      try {
        await runInWorkflowRuntime({
          workflowId: payload.workflowId,
          workflowRunId: payload.workflowRunId ?? sourceWorkflow.run_id ?? payload.workflowId,
          taskQueue: sourceWorkflow.queue,
          workflowType: payload.workflowType,
          continueAsNew: () => {
            throw new WorkflowQueryReady('workflow continued as new');
          },
          executeActivity: (name) => this.replayActivityForQuery(replay, handlers, name),
          executeChild: (name) => this.replayChildForQuery(replay, handlers, name),
          sleep: (ms) => this.replayTimerForQuery(replay, handlers, ms),
          condition: (predicate) => this.replayConditionForQuery(predicate),
          beforeCondition: () => handlers.applyUpdates(false),
          cancellationRequested: () => replay.isCancellationRequested(),
          now: () => replay.now(),
          setSignalHandler: (name, handler) => handlers.setSignalHandler(name, handler),
          setQueryHandler: (name, handler) => handlers.setQueryHandler(name, handler),
          setUpdateHandler: (name, handler) => handlers.setUpdateHandler(name, handler),
          emit: async () => undefined,
        }, () => workflow(...(sourceTask.payload?.args ?? [])));
        // A replay that returns normally must have consumed every recorded
        // body command, so the interaction sees state consistent with history.
        replay.checkBodyConsumed();
      } catch (err) {
        // Nondeterminism is sticky on every exit from interaction replay.
        throwIfNondeterministic(replay);
        if (!(err instanceof WorkflowQueryReady)) {
          throw err;
        }
      }
      throwIfNondeterministic(replay);
      const handler = kind === 'query' ? handlers.queryHandler(name) : handlers.updateHandler(name);
      if (!handler) {
        throw ApplicationFailure.nonRetryable(`${kind} ${name} is not registered`, missingCode, name);
      }
      const value = await Promise.resolve(handler(...(payload.args ?? [])));
      if (lease.aborted) return;
      await this.emit(task.id, 'completed', kind, `completed ${kind} ${name}`);
      if (lease.aborted) return;
      await this.connection.completeTask(task.id, this.identity, {
        value,
        message: `${kind} completed`,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      }).catch(ignoreTerminalTaskMutation);
    } catch (err) {
      if (lease.aborted) return;
      const { message, failure } = taskFailureReport(err);
      await this.emit(task.id, 'failed', kind, message).catch(() => undefined);
      if (lease.aborted) return;
      await this.connection.failTask(task.id, this.identity, message, {
        failure,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      }).catch(ignoreTerminalTaskMutation);
    }
  }

  /**
   * Enqueues the successor, then completes the current task as continued. The
   * two requests are not atomic. A redelivery or retry of the current task
   * resends the same successor request under a key derived from the task ID,
   * so the server answers the first successor instead of starting another.
   * A resend outside that key's scope meets the workflow-ID reuse check
   * instead; a derived successor ID then adopts the run it names.
   */
  private async completeWorkflowAsContinued(
    task: Task<WorkflowPayload>,
    command: ContinueAsNewCommand,
    startedAt: string,
    lease: AbortSignal,
  ): Promise<void> {
    if (lease.aborted) return;
    const currentWorkflowId = task.payload?.workflowId ?? task.id;
    const idempotencyKey = await continuationIdempotencyKey(task.id);
    const nextWorkflowId = command.options.workflowId ?? idempotencyKey;
    const taskQueue = command.options.taskQueue ?? task.queue;
    const nextTask = await this.connection.enqueueTask<WorkflowPayload>({
      type: `workflow:${command.workflowType}`,
      queue: taskQueue,
      namespace: task.namespace,
      payload: {
        namespace: task.namespace,
        workflowType: command.workflowType,
        workflowId: nextWorkflowId,
        continuedFromWorkflowId: currentWorkflowId,
        runTimeoutMs: command.options.workflowRunTimeoutMs,
        retry: command.options.retry,
        args: command.args,
      },
      lease_timeout_seconds: command.options.leaseTimeoutSeconds,
    }, { idempotencyKey }).catch(async (error: unknown) => {
      if (command.options.workflowId != null) throw error;
      return this.adoptContinuation(error, nextWorkflowId, command.workflowType, task.namespace);
    });
    if (lease.aborted) return;
    await this.emit(task.id, 'completed', 'workflow', `continued workflow as new ${command.workflowType}`, {
      workflowType: command.workflowType,
      workflowId: nextWorkflowId,
      taskQueue,
    });
    if (lease.aborted) return;
    await this.connection.completeTask(task.id, this.identity, {
      message: 'workflow continued as new',
      continue_as_new: {
        workflow_id: nextWorkflowId,
        workflow_type: command.workflowType,
        task_queue: taskQueue,
        task_id: nextTask.id,
      },
      started_at: startedAt,
      finished_at: new Date().toISOString(),
    }).catch(ignoreTerminalTaskMutation);
  }

  /**
   * Recovers the successor an earlier attempt of this task enqueued when a
   * resend falls outside the key's idempotency scope (another Agent identity,
   * or after the server's retention) and the server refuses the derived
   * successor workflow ID as an existing run with 409 `CONFLICT`. Only the
   * derived ID is adopted: it names this task's successor and nothing else.
   * Any other outcome rethrows `enqueueError`, leaving the task for redelivery.
   */
  private async adoptContinuation(
    enqueueError: unknown,
    workflowId: string,
    workflowType: string,
    namespace: string,
  ): Promise<{ id: string }> {
    if (!(enqueueError instanceof AgentAPIError) || enqueueError.status !== 409 || enqueueError.code !== 'CONFLICT') {
      throw enqueueError;
    }
    const existing = await this.connection.getWorkflow(workflowId).catch(() => undefined);
    if (!existing || existing.id !== workflowId || existing.type !== workflowType || existing.namespace !== namespace || !existing.task_id) {
      throw enqueueError;
    }
    return { id: existing.task_id };
  }

  private async executeActivityCommand(
    workflowTask: Task<WorkflowPayload>,
    replay: WorkflowReplay,
    handlers: WorkflowHandlers,
    name: string,
    args: unknown[],
    options: ActivityOptions,
  ): Promise<unknown> {
    handlers.applyUpdates(true, options.cancellationScope);
    this.throwIfCancelled(replay, options.cancellationScope);
    const scheduled = replayCommand(() => replay.nextActivity(name));
    this.throwIfCancelled(replay, options.cancellationScope);
    if (scheduled?.task_id) {
      const taskId = scheduled.task_id;
      return afterReplayedCommand(handlers, async () => {
        const task = await this.connection.getTask<ActivityInvocationPayload>(taskId);
        if (task.state === 'succeeded') return task.result?.value;
        if (task.state === 'failed') {
          if (replay.isActivityCanceled(scheduled)) {
            throw new CancelledFailure(replay.activityCancellationReason(scheduled));
          }
          if (replay.hasActivityRetryScheduled(scheduled)) {
            return this.executeActivityCommand(workflowTask, replay, handlers, name, args, options);
          }
          throw ApplicationFailure.create({ message: task.error ?? 'activity failed', type: 'ActivityFailure' });
        }
        throw new WorkflowBlocked(`waiting for activity ${name}`, options.cancellationScope);
      });
    }
    await this.scheduleInOrder(replay, () => this.connection.enqueueTask<ActivityInvocationPayload>({
      type: `activity:${name}`,
      namespace: workflowTask.namespace,
      queue: workflowTask.queue,
      payload: {
        activityType: name,
        workflowId: workflowTask.payload?.workflowId ?? workflowTask.id,
        workflowRunId: workflowTask.payload?.runId,
        workflowTaskId: workflowTask.id,
        attempt: 1,
        cancellationType: options.cancellationType,
        retry: options.retry,
        args,
      },
      lease_timeout_seconds: options.startToCloseTimeoutMs ? Math.ceil(options.startToCloseTimeoutMs / 1000) : undefined,
    }));
    throw new WorkflowBlocked(`scheduled activity ${name}`, options.cancellationScope);
  }

  private async executeTimerCommand(
    workflowTask: Task<WorkflowPayload>,
    replay: WorkflowReplay,
    handlers: WorkflowHandlers,
    durationMs: number,
    cancellationScope: 'cancellable' | 'non_cancellable' = 'cancellable',
  ): Promise<void> {
    handlers.applyUpdates(true, cancellationScope);
    this.throwIfCancelled(replay, cancellationScope);
    const started = replayCommand(() => replay.nextTimer(durationMs));
    this.throwIfCancelled(replay, cancellationScope);
    if (started?.task_id) {
      return afterReplayedCommand(handlers, async () => {
        const firedIndex = replay.timerFiredIndex(started);
        if (firedIndex < 0) throw new WorkflowBlocked('waiting for timer', cancellationScope);
        handlers.beforeTimerFired(firedIndex, cancellationScope);
        replay.observeTimerFired(started);
      });
    }
    const normalizedDurationMs = Math.max(0, Math.round(durationMs));
    const timerId = crypto.randomUUID();
    const fireAt = new Date(Date.now() + normalizedDurationMs).toISOString();
    await this.scheduleInOrder(replay, () => this.connection.enqueueTask<TimerPayload>({
      type: 'timer',
      namespace: workflowTask.namespace,
      queue: workflowTask.queue,
      payload: {
        workflowId: workflowTask.payload?.workflowId ?? workflowTask.id,
        workflowRunId: workflowTask.payload?.runId,
        workflowTaskId: workflowTask.id,
        timerId,
        durationMs: normalizedDurationMs,
        fireAt,
      },
    }));
    throw new WorkflowBlocked(`scheduled timer for ${normalizedDurationMs}ms`, cancellationScope);
  }

  private async executeChildWorkflowCommand(
    workflowTask: Task<WorkflowPayload>,
    replay: WorkflowReplay,
    handlers: WorkflowHandlers,
    workflowType: string,
    args: unknown[],
    options: ChildWorkflowOptions,
  ): Promise<unknown> {
    handlers.applyUpdates(true, options.cancellationScope);
    this.throwIfCancelled(replay, options.cancellationScope);
    const started = replayCommand(() => replay.nextChild(workflowType));
    this.throwIfCancelled(replay, options.cancellationScope);
    if (started) {
      return afterReplayedCommand(handlers, async () => {
        const childWorkflowId = childWorkflowIdFromEvent(started);
        if (!childWorkflowId) {
          throw ApplicationFailure.nonRetryable('child workflow history is missing child workflow ID', 'InvalidChildWorkflowHistory');
        }
        const child = await this.connection.getWorkflow(childWorkflowRunIdFromEvent(started) ?? childWorkflowId);
        if (child.state === 'succeeded') return child.result?.value;
        if (child.state === 'failed') {
          throw ApplicationFailure.create({ message: child.error ?? 'child workflow failed', type: 'ChildWorkflowFailure' });
        }
        throw new WorkflowBlocked(`waiting for child workflow ${workflowType}`, options.cancellationScope);
      });
    }
    const childWorkflowId = options.workflowId ?? crypto.randomUUID();
    await this.scheduleInOrder(replay, () => this.connection.enqueueTask<WorkflowPayload>({
      type: `workflow:${workflowType}`,
      namespace: workflowTask.namespace,
      queue: options.taskQueue ?? workflowTask.queue,
      payload: {
        namespace: workflowTask.namespace,
        workflowType,
        workflowId: childWorkflowId,
        parentWorkflowId: workflowTask.payload?.workflowId ?? workflowTask.id,
        parentWorkflowRunId: workflowTask.payload?.runId,
        parentWorkflowTaskId: workflowTask.id,
        parentCancellationType: options.cancellationType,
        runTimeoutMs: options.workflowRunTimeoutMs,
        retry: options.retry,
        args,
      },
      lease_timeout_seconds: options.leaseTimeoutSeconds,
    }));
    throw new WorkflowBlocked(`scheduled child workflow ${workflowType}`, options.cancellationScope);
  }

  private async executeConditionCommand(
    workflowTask: Task<WorkflowPayload>,
    replay: WorkflowReplay,
    handlers: WorkflowHandlers,
    predicate: () => boolean,
    timeoutMs?: number,
    cancellationScope: 'cancellable' | 'non_cancellable' = 'cancellable',
  ): Promise<boolean> {
    handlers.applyUpdates(false);
    this.throwIfCancelled(replay, cancellationScope);
    if (predicate()) return true;
    if (timeoutMs == null) {
      throw new WorkflowBlocked('waiting for condition', cancellationScope);
    }
    await this.executeTimerCommand(workflowTask, replay, handlers, timeoutMs, cancellationScope);
    return predicate();
  }

  private async executeActivityTask(task: Task<ActivityInvocationPayload>, lease: AbortController): Promise<void> {
    const startedAt = new Date().toISOString();
    const activityType = task.payload?.activityType ?? task.type.replace(/^activity:/, '');
    const activity = this.activities[activityType];
    try {
      if (!activity) {
        throw ApplicationFailure.nonRetryable(`activity ${activityType} is not registered`, 'ActivityNotRegistered', activityType);
      }
      await this.emit(task.id, 'started', 'activity', `started activity ${activityType}`, { activityType });
      if (lease.signal.aborted) return;
      const value = await withTimeout(
        runInActivityRuntime({
          taskId: task.id,
          activityType,
          signal: lease.signal,
          heartbeat: async (details) => {
            try {
              await this.connection.heartbeatTask(task.id, this.identity, {
                kind: 'heartbeat',
                stage: 'activity',
                message: `activity ${activityType} heartbeat`,
                details,
              });
            } catch (err) {
              if (isTerminalTaskMutation(err)) loseLease(lease, task);
              throw err;
            }
          },
          emit: async (event) => {
            // Output after a lost lease belongs to no task this Agent owns.
            if (lease.signal.aborted) return;
            await this.connection.appendTaskEvent(task.id, this.identity, event);
          },
        }, () => Promise.resolve(activity(...(task.payload?.args ?? [])))),
        activityTimeoutMs(task.lease_timeout_seconds),
        `activity ${activityType} timed out`,
      );
      if (lease.signal.aborted) return;
      await this.emit(task.id, 'completed', 'activity', `completed activity ${activityType}`);
      if (lease.signal.aborted) return;
      await this.connection.completeTask(task.id, this.identity, {
        value,
        message: 'activity completed',
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      }).catch(ignoreTerminalTaskMutation);
    } catch (err) {
      if (lease.signal.aborted) return;
      const { message, failure } = taskFailureReport(err);
      await this.emit(task.id, 'failed', 'activity', message).catch(() => undefined);
      if (lease.signal.aborted) return;
      await this.connection.failTask(task.id, this.identity, message, {
        failure,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
      }).catch(ignoreTerminalTaskMutation);
    }
  }

  private async replayActivityForQuery(replay: WorkflowReplay, handlers: WorkflowHandlers, name: string): Promise<unknown> {
    handlers.applyUpdates(true);
    if (replay.isCancellationRequested()) throw new WorkflowQueryReady('workflow cancelled');
    const scheduled = replayCommand(() => replay.nextActivity(name));
    if (replay.isCancellationRequested()) throw new WorkflowQueryReady('workflow cancelled');
    if (!scheduled?.task_id) {
      throw new WorkflowQueryReady();
    }
    const taskId = scheduled.task_id;
    return afterReplayedCommand(handlers, async () => {
      const task = await this.connection.getTask<ActivityInvocationPayload>(taskId);
      if (task.state === 'succeeded') return task.result?.value;
      if (task.state === 'failed') {
        if (replay.isActivityCanceled(scheduled)) {
          throw new WorkflowQueryReady('activity cancelled');
        }
        if (replay.hasActivityRetryScheduled(scheduled)) {
          return this.replayActivityForQuery(replay, handlers, name);
        }
        throw ApplicationFailure.create({ message: task.error ?? 'activity failed', type: 'ActivityFailure' });
      }
      throw new WorkflowQueryReady(`waiting for activity ${name}`);
    });
  }

  private async replayTimerForQuery(replay: WorkflowReplay, handlers: WorkflowHandlers, durationMs: number): Promise<void> {
    handlers.applyUpdates(true);
    if (replay.isCancellationRequested()) throw new WorkflowQueryReady('workflow cancelled');
    const started = replayCommand(() => replay.nextTimer(durationMs));
    if (replay.isCancellationRequested()) throw new WorkflowQueryReady('workflow cancelled');
    if (!started?.task_id) {
      throw new WorkflowQueryReady('waiting for timer');
    }
    return afterReplayedCommand(handlers, async () => {
      const firedIndex = replay.timerFiredIndex(started);
      if (firedIndex < 0) throw new WorkflowQueryReady('waiting for timer');
      handlers.beforeTimerFired(firedIndex);
      replay.observeTimerFired(started);
    });
  }

  private async replayChildForQuery(replay: WorkflowReplay, handlers: WorkflowHandlers, name: string): Promise<unknown> {
    handlers.applyUpdates(true);
    if (replay.isCancellationRequested()) throw new WorkflowQueryReady('workflow cancelled');
    const started = replayCommand(() => replay.nextChild(name));
    if (replay.isCancellationRequested()) throw new WorkflowQueryReady('workflow cancelled');
    if (!started) {
      throw new WorkflowQueryReady();
    }
    return afterReplayedCommand(handlers, async () => {
      const childWorkflowId = childWorkflowIdFromEvent(started);
      if (!childWorkflowId) {
        throw ApplicationFailure.nonRetryable('child workflow history is missing child workflow ID', 'InvalidChildWorkflowHistory');
      }
      const child = await this.connection.getWorkflow(childWorkflowRunIdFromEvent(started) ?? childWorkflowId);
      if (child.state === 'succeeded') return child.result?.value;
      if (child.state === 'failed') {
        throw ApplicationFailure.create({ message: child.error ?? 'child workflow failed', type: 'ChildWorkflowFailure' });
      }
      throw new WorkflowQueryReady(`waiting for child workflow ${name}`);
    });
  }

  private async replayConditionForQuery(predicate: () => boolean): Promise<boolean> {
    // Query replay should stop once the workflow would block or observe cancellation.
    if (predicate()) return true;
    throw new WorkflowQueryReady('waiting for condition');
  }

  /**
   * Schedules a new command after every earlier one in this invocation. Commands
   * issued concurrently (for example with Promise.all) are then recorded in call
   * order, which is the order replay consumes them.
   */
  /**
   * Reads a run's history for replay. A history past the connection's
   * `historyLimits` only grows, so redelivery cannot succeed: it becomes the
   * non-retryable `WorkflowHistoryLimitExceeded` failure.
   */
  private async workflowHistory(workflowRunId: string): Promise<WorkflowHistoryEvent[]> {
    try {
      return await this.connection.getWorkflowHistory(workflowRunId);
    } catch (error) {
      if (!(error instanceof HistoryLimitError)) throw error;
      throw ApplicationFailure.nonRetryable(
        `workflow history exceeds the limit of ${error.maximum} ${error.limit}; continue as new before reaching it or raise the connection's historyLimits`,
        'WorkflowHistoryLimitExceeded',
        error.limit,
        error.maximum,
      );
    }
  }

  /**
   * Reads, once per replay, which task issued each command event that could
   * belong to an update. A command task's payload names its scheduling task
   * and never changes.
   */
  private async readCommandOwners(history: WorkflowHistoryEvent[]): Promise<CommandOwners> {
    const owners: Record<string, string> = {};
    for (const taskId of ownershipCandidates(history)) {
      const task = await this.connection.getTask<{ workflowTaskId?: string; parentWorkflowTaskId?: string }>(taskId);
      const owner = task.payload?.workflowTaskId ?? task.payload?.parentWorkflowTaskId;
      // Every SDK records the scheduling task, so a command task without one is
      // unreadable rather than body-owned.
      if (!owner) throw new Error(`postgrip-agent: command task ${taskId} names no scheduling task`);
      owners[taskId] = owner;
    }
    return owners;
  }

  private async drainCommands(replay: WorkflowReplay): Promise<void> {
    for (;;) {
      const tail = this.commandQueues.get(replay);
      if (!tail) return;
      await tail.catch(() => undefined);
      if (this.commandQueues.get(replay) === tail) return;
    }
  }

  private scheduleInOrder<T>(replay: WorkflowReplay, schedule: () => Promise<T>): Promise<T> {
    const previous = this.commandQueues.get(replay) ?? Promise.resolve();
    // A failed earlier enqueue rejects every later one, so history never
    // records a later command without the earlier one. A lost lease rejects
    // every command not yet sent.
    const next = previous.then(() => {
      throwIfLeaseLost(this.leases.get(replay));
      return schedule();
    });
    this.commandQueues.set(replay, next);
    next.catch(() => undefined);
    return next;
  }

  private throwIfCancelled(replay: WorkflowReplay, cancellationScope: 'cancellable' | 'non_cancellable' = 'cancellable'): void {
    if (cancellationScope === 'non_cancellable' || !replay.isCancellationRequested()) {
      return;
    }
    throw new CancelledFailure(replay.cancellationReason());
  }

  private async emit(
    taskId: string,
    kind: 'started' | 'heartbeat' | 'milestone' | 'progress' | 'completed' | 'failed',
    stage?: string,
    message?: string,
    details?: Record<string, unknown>,
  ): Promise<void> {
    await this.connection.appendTaskEvent(taskId, this.identity, { kind, stage, message, details });
  }

  /**
   * Renews the task's lease while `fn` runs. When PostGrip answers a renewal
   * with a terminal or not-leased 409, the Agent no longer owns the task: it
   * aborts the lease signal passed to `fn` and stops renewing, and `fn` must
   * then report nothing. Other renewal failures are retried on the next tick.
   */
  private async withLeaseRenewal<T>(
    task: Task<WorkflowPayload | ActivityInvocationPayload | WorkflowQueryPayload | WorkflowUpdatePayload>,
    fn: (lease: AbortController) => Promise<T>,
  ): Promise<T> {
    let stopped = false;
    const controller = new AbortController();
    const lease = new AbortController();
    const intervalMs = leaseRenewalIntervalMs(task.lease_timeout_seconds);
    const renew = async () => {
      await this.connection.heartbeatTask(task.id, this.identity, {
        kind: 'heartbeat',
        stage: 'lease',
        message: `renewed ${task.type} lease`,
      });
    };
    const loop = (async () => {
      while (!stopped && !lease.signal.aborted) {
        await delay(intervalMs, controller.signal);
        if (stopped || lease.signal.aborted) return;
        try {
          await renew();
        } catch (err) {
          if (isTerminalTaskMutation(err)) {
            loseLease(lease, task);
            return;
          }
        }
      }
    })();
    try {
      return await fn(lease);
    } finally {
      stopped = true;
      controller.abort();
      await loop;
    }
  }

}
/** Raised inside task work once the Agent no longer holds the task's lease. */
class LeaseLost extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeaseLost';
  }
}

function loseLease(lease: AbortController, task: Task<unknown>): void {
  if (!lease.signal.aborted) {
    lease.abort(new LeaseLost(`postgrip-agent: task ${task.id} is no longer leased by this agent`));
  }
}

function throwIfLeaseLost(lease: AbortSignal | undefined): void {
  if (lease?.aborted) throw lease.reason;
}

class WorkflowBlocked extends Error {
  constructor(message: string, readonly cancellationScope: 'cancellable' | 'non_cancellable' = 'cancellable') {
    super(message);
    this.name = 'WorkflowBlocked';
  }
}

class WorkflowQueryReady extends Error {
  constructor(message = 'query handlers ready') {
    super(message);
    this.name = 'WorkflowQueryReady';
  }
}

/**
 * Per-invocation handler registries. Replay supplies the recorded signal
 * arguments and update boundaries; the runtime owns the handlers and invokes
 * them. `suspend` builds the error that stops this invocation at a pending
 * update: a blocked workflow task, or a ready query or update replay.
 */
class WorkflowHandlers {
  private readonly queryHandlers = new Map<string, (...args: unknown[]) => unknown>();
  private readonly updateHandlers = new Map<string, (...args: unknown[]) => unknown>();

  constructor(
    private readonly replay: WorkflowReplay,
    private readonly suspend: (message: string, cancellationScope?: CancellationScopeType) => Error,
  ) {}

  setSignalHandler(name: string, handler: (...args: unknown[]) => unknown): void {
    for (const args of this.replay.signalArgs(name)) {
      handler(...args);
    }
  }

  setQueryHandler(name: string, handler: (...args: unknown[]) => unknown): void {
    this.queryHandlers.set(name, handler);
  }

  queryHandler(name: string): ((...args: unknown[]) => unknown) | undefined {
    return this.queryHandlers.get(name);
  }

  setUpdateHandler(name: string, handler: (...args: unknown[]) => unknown): void {
    this.updateHandlers.set(name, handler);
    // Code after registration observes the updates replay has reached.
    this.applyUpdates(false);
  }

  updateHandler(name: string): ((...args: unknown[]) => unknown) | undefined {
    return this.updateHandlers.get(name);
  }

  /**
   * Applies, in history order, the update boundaries replay has reached: those
   * before the body's earliest unconsumed command and, when `limit` is
   * non-negative, before that history index. A failed update is consumed
   * without running its handler. A completed update consumes its boundary,
   * which moves the clock to it, and runs its handler as the owner of its own
   * commands. The handler is invoked as the previous release invoked it: an
   * `async` handler runs synchronously up to its first `await` and is not
   * awaited.
   *
   * Strict application runs before each command: a pending update stops the
   * invocation there, and a completed update whose handler is not registered is
   * a determinism error. Deferred application runs after a replayed command, on
   * handler registration and before a `condition` predicate, and stops without
   * error at either so later code can register the handler.
   */
  applyUpdates(strict: boolean, cancellationScope?: CancellationScopeType, limit = -1): void {
    // A handler's own commands never apply later boundaries; that would run a
    // later update inside an earlier one.
    if (this.replay.handlerActive()) return;
    for (;;) {
      const update = this.replay.nextUpdateBefore(limit);
      if (!update) return;
      if (update.failed) {
        this.replay.consumeUpdate(update.taskId);
        continue;
      }
      if (!update.completed) {
        if (!strict) return;
        throw this.suspend(`workflow replay reached pending update ${update.name}`, cancellationScope);
      }
      const handler = this.updateHandlers.get(update.name);
      if (!handler) {
        if (!strict) return;
        throw determinismViolation(this.replay.missingUpdateHandler(update).message);
      }
      this.replay.consumeUpdate(update.taskId);
      const restore = this.replay.enterOwner(update.taskId, false);
      let raised = false;
      let error: unknown;
      try {
        handler(...update.args);
      } catch (thrown) {
        raised = true;
        error = thrown;
      } finally {
        restore();
      }
      // Control-flow errors propagate unchanged; only a handler that returned
      // or raised an application error is checked for commands it left over.
      if (raised && (this.replay.determinismError || isReplayControlError(error))) throw error;
      replayCommand(() => this.replay.checkOwnerConsumed(update.taskId));
      if (raised) throw error;
    }
  }

  /**
   * Before a replayed timer resolves as fired, applies the update boundaries
   * recorded before its `TimerFired` event, so their handlers observe the same
   * time whether or not the fire was recorded when they replayed. A pending
   * update recorded before the fire whose handler is registered stops the
   * invocation instead, so its live handler runs at the time its completed
   * replay later observes.
   */
  beforeTimerFired(firedIndex: number, cancellationScope?: CancellationScopeType): void {
    if (this.replay.handlerActive()) return;
    this.applyUpdates(false, cancellationScope, firedIndex);
    const pending = this.replay.nextUpdateBefore(firedIndex);
    if (pending && !pending.completed && !pending.failed && this.updateHandlers.has(pending.name)) {
      throw this.suspend(`workflow replay reached pending update ${pending.name}`, cancellationScope);
    }
  }
}

/** Errors that stop or fail an invocation rather than count as a handler's application outcome. */
function isReplayControlError(error: unknown): boolean {
  return error instanceof WorkflowBlocked
    || error instanceof WorkflowQueryReady
    || error instanceof CancelledFailure
    || error instanceof LeaseLost;
}

/**
 * Resolves a replayed command, then applies, in deferred mode, the update
 * boundaries its consumption reached, whatever the command's outcome. An error
 * from applying them takes precedence over the command's own.
 */
async function afterReplayedCommand<T>(handlers: WorkflowHandlers, resolve: () => Promise<T>): Promise<T> {
  let value: T;
  try {
    value = await resolve();
  } catch (error) {
    handlers.applyUpdates(false);
    throw error;
  }
  handlers.applyUpdates(false);
  return value;
}

function throwIfNondeterministic(replay: WorkflowReplay): void {
  if (replay.determinismError) {
    throw determinismViolation(replay.determinismError.message);
  }
}

/** Runs one replay step, translating a replay-owned determinism error into the public failure. */
function replayCommand<T>(step: () => T): T {
  try {
    return step();
  } catch (err) {
    if (err instanceof DeterminismError) {
      throw determinismViolation(err.message);
    }
    throw err;
  }
}

function childWorkflowIdFromEvent(event: WorkflowHistoryEvent): string | undefined {
  const childWorkflowId = event.attributes?.child_workflow_id;
  return typeof childWorkflowId === 'string' ? childWorkflowId : undefined;
}

function childWorkflowRunIdFromEvent(event: WorkflowHistoryEvent): string | undefined {
  const childWorkflowRunId = event.attributes?.child_run_id;
  return typeof childWorkflowRunId === 'string' ? childWorkflowRunId : undefined;
}

/**
 * The continue-as-new enqueue key and default successor workflow ID for one
 * workflow task: `continue-` and the SHA-256 hex digest of its task ID, as in
 * every SDK. It is stable across redeliveries of that task.
 */
async function continuationIdempotencyKey(taskId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(taskId)));
  return `continue-${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function determinismViolation(message: string): ApplicationFailure {
  return ApplicationFailure.nonRetryable(message, 'WorkflowDeterminismViolation');
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}
