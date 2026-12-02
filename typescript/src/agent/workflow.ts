import { AsyncLocalStorage } from 'node:async_hooks';

import { milestoneEvent } from './_events.js';
import { setBoundedTimeout } from './_lease.js';
import { ApplicationFailure } from './errors.js';
import type {
  ActivityFunction,
  ActivityOptions,
  ChildWorkflowOptions,
  ContinueAsNewOptions,
  CancellationScopeType,
  WorkflowFunction,
  WorkflowQueryDefinition,
  WorkflowSignalDefinition,
  WorkflowUpdateDefinition,
} from './types.js';

interface WorkflowRuntime {
  workflowId: string;
  workflowRunId: string;
  taskQueue: string;
  workflowType: string;
  executeActivity: (name: string, args: unknown[], options: ActivityOptions) => Promise<unknown>;
  executeChild: (name: string, args: unknown[], options: ChildWorkflowOptions) => Promise<unknown>;
  continueAsNew: (workflowType: string, args: unknown[], options: ContinueAsNewOptions) => never;
  sleep: (ms: number, cancellationScope?: CancellationScopeType) => Promise<void>;
  condition: (predicate: () => boolean, timeoutMs?: number, cancellationScope?: CancellationScopeType) => Promise<boolean>;
  /** Applies the update boundaries replay has reached before a predicate is evaluated. */
  beforeCondition?: () => void;
  cancellationRequested: () => boolean;
  /** The replay's logical clock; undefined means no start time is recorded. */
  now: () => Date | undefined;
  setSignalHandler: (name: string, handler: (...args: unknown[]) => unknown) => void;
  setQueryHandler: (name: string, handler: (...args: unknown[]) => unknown) => void;
  setUpdateHandler: (name: string, handler: (...args: unknown[]) => unknown) => void;
  emit: (event: { kind?: 'milestone' | 'progress'; stage?: string; message?: string; details?: Record<string, unknown> }) => Promise<void>;
}

const workflowRuntimeStorage = new AsyncLocalStorage<WorkflowRuntime>();
// Each async branch carries its own innermost scope. Promise.all siblings
// started outside a scope never observe it, and a branch's scope exit cannot
// remove a sibling's scope; branches started inside a scope inherit it.
const cancellationScopeStorage = new AsyncLocalStorage<CancellationScopeType>();

export class CancellationScope {
  static async cancellable<R>(fn: () => Promise<R> | R): Promise<R> {
    return runInCancellationScope('cancellable', fn);
  }

  static async nonCancellable<R>(fn: () => Promise<R> | R): Promise<R> {
    return runInCancellationScope('non_cancellable', fn);
  }

  static current(): CancellationScopeType {
    return currentCancellationScope();
  }
}

export interface WorkflowInfo {
  workflowId: string;
  workflowRunId: string;
  taskQueue: string;
  workflowType: string;
  /**
   * The workflow's logical time, derived from durable history: a new UTC
   * `Date` with millisecond precision on each `workflowInfo()` call. It starts
   * at the workflow's start and advances to the times of the history events
   * replay consumes, so every replay of the same history observes the same
   * values. Without any recorded start time it is 0001-01-01T00:00:00.000Z.
   */
  now: Date;
}

// 0001-01-01T00:00:00.000Z, Go's zero time and Python's datetime.min, so every
// SDK reports the same instant when no start time is recorded. It is a literal
// because Date.UTC maps years 0-99 to 1900-1999.
const NO_START_TIME_MS = -62_135_596_800_000;

export function workflowInfo(): WorkflowInfo {
  const runtime = currentRuntime();
  return {
    workflowId: runtime.workflowId,
    workflowRunId: runtime.workflowRunId,
    taskQueue: runtime.taskQueue,
    workflowType: runtime.workflowType,
    now: runtime.now() ?? new Date(NO_START_TIME_MS),
  };
}

export interface WorkflowMilestoneOptions {
  index?: number;
  total?: number;
  status?: 'started' | 'completed' | 'failed' | 'skipped';
  details?: Record<string, unknown>;
}

export async function milestone(name: string, options: WorkflowMilestoneOptions = {}): Promise<void> {
  const runtime = currentRuntime();
  await runtime.emit(milestoneEvent(name, options));
}

export function sleep(ms: number): Promise<void> {
  const runtime = workflowRuntimeStorage.getStore();
  if (runtime) {
    return runtime.sleep(ms, currentCancellationScope());
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function condition(predicate: () => boolean, timeoutMs?: number): Promise<boolean> {
  const runtime = currentRuntime();
  try {
    runtime.beforeCondition?.();
  } catch (error) {
    return Promise.reject(error);
  }
  if (predicate()) return Promise.resolve(true);
  return runtime.condition(predicate, timeoutMs, currentCancellationScope());
}

export function cancellationRequested(): boolean {
  const runtime = currentRuntime();
  return currentCancellationScope() !== 'non_cancellable' && runtime.cancellationRequested();
}

export function proxyActivities<T extends Record<string, ActivityFunction>>(options: ActivityOptions = {}): T {
  return new Proxy({}, {
    get(_target, property) {
      if (typeof property !== 'string') return undefined;
      return async (...args: unknown[]) => executeActivity(property, args, options);
    },
  }) as T;
}

export async function executeChild<WF extends WorkflowFunction>(
  workflow: WF | string,
  options: ChildWorkflowOptions<Parameters<WF>> = {},
): Promise<Awaited<ReturnType<WF>>> {
  const workflowType = typeof workflow === 'string' ? workflow : workflow.name;
  if (!workflowType) {
    throw new Error('child workflow type is required');
  }
  const runtime = currentRuntime();
  const args = options.args ?? ([] as unknown as Parameters<WF>);
  return await runtime.executeChild(workflowType, args, { ...options, cancellationScope: currentCancellationScope() }) as Awaited<ReturnType<WF>>;
}

export function continueAsNew<WF extends WorkflowFunction>(
  workflow?: WF | string,
  options: ContinueAsNewOptions<Parameters<WF>> = {},
): never {
  const runtime = currentRuntime();
  const workflowType = options.workflowType ?? (typeof workflow === 'string' ? workflow : workflow?.name) ?? runtime.workflowType;
  if (!workflowType) {
    throw new Error('workflow type is required');
  }
  const args = options.args ?? ([] as unknown as Parameters<WF>);
  return runtime.continueAsNew(workflowType, args, options);
}

export function defineSignal<Args extends unknown[] = []>(name: string): WorkflowSignalDefinition<Args> {
  return { name, type: 'signal', args: [] as unknown as Args };
}

export function defineQuery<R = unknown, Args extends unknown[] = []>(name: string): WorkflowQueryDefinition<R, Args> {
  return { name, type: 'query', args: [] as unknown as Args, result: undefined as R };
}

export function defineUpdate<R = unknown, Args extends unknown[] = []>(name: string): WorkflowUpdateDefinition<R, Args> {
  return { name, type: 'update', args: [] as unknown as Args, result: undefined as R };
}

export function setHandler(definition: WorkflowSignalDefinition | WorkflowQueryDefinition | WorkflowUpdateDefinition, handler: (...args: unknown[]) => unknown): void {
  const runtime = currentRuntime();
  if (definition.type === 'signal') {
    runtime.setSignalHandler(definition.name, handler);
    return;
  }
  if (definition.type === 'update') {
    runtime.setUpdateHandler(definition.name, handler);
    return;
  }
  runtime.setQueryHandler(definition.name, handler);
}

export function validateWorkflowSandbox(workflow: WorkflowFunction): void {
  if ((workflow as { postgripWorkflowSandboxed?: boolean }).postgripWorkflowSandboxed === false) {
    return;
  }
  const source = Function.prototype.toString.call(workflow);
  const bannedCalls: Array<[RegExp, string, string]> = [
    [/\bDate\.now\s*\(/, 'Date.now()', 'use workflowInfo().now for workflow time, or an activity for wall time'],
    [/\bnew\s+Date\s*\(/, 'new Date()', 'use workflowInfo().now for workflow time, or an activity for wall time'],
    [/\bMath\.random\s*\(/, 'Math.random()', 'move randomness into an activity'],
    [/\bcrypto\.randomUUID\s*\(/, 'crypto.randomUUID()', 'generate IDs in the client, options, or an activity'],
    [/\bsetTimeout\s*\(/, 'setTimeout()', 'use sleep() for durable timers'],
    [/\bsetInterval\s*\(/, 'setInterval()', 'use sleep() for durable timers'],
  ];
  const violations = bannedCalls
    .filter(([pattern]) => pattern.test(source))
    .map(([, call, reason]) => `${call} is not allowed, ${reason}`);
  if (violations.length > 0) {
    throw ApplicationFailure.nonRetryable(
      `workflow sandbox rejected nondeterministic API use: ${violations.join('; ')}`,
      'WorkflowDeterminismViolation',
    );
  }
}

export async function runInWorkflowRuntime<R>(runtime: WorkflowRuntime, fn: () => Promise<R> | R): Promise<R> {
  // A workflow, query or update replay starts in the default scope regardless
  // of the caller's async context.
  return workflowRuntimeStorage.run(runtime, () => cancellationScopeStorage.run('cancellable', async () => await fn()));
}

export class ContinueAsNewCommand extends Error {
  readonly workflowType: string;
  readonly args: unknown[];
  readonly options: ContinueAsNewOptions;

  constructor(workflowType: string, args: unknown[], options: ContinueAsNewOptions) {
    super(`continue workflow as new ${workflowType}`);
    this.name = 'ContinueAsNewCommand';
    this.workflowType = workflowType;
    this.args = args;
    this.options = options;
  }
}

async function executeActivity(name: string, args: unknown[], options: ActivityOptions): Promise<unknown> {
  const runtime = currentRuntime();
  // Dispatch before awaiting the progress event: the runtime takes this
  // command's replay and scheduling position synchronously, so concurrent
  // calls keep call order regardless of how fast each event request returns.
  const emitted = runtime.emit({
    stage: 'activity',
    message: `scheduling activity ${name}`,
    details: { activity: name },
  });
  const result = runtime.executeActivity(name, args, { ...options, cancellationScope: currentCancellationScope() });
  // The command's outcome wins over the auxiliary event: once the command may
  // have been scheduled, a failed event must not turn suspension into failure.
  const [event, command] = await Promise.allSettled([emitted, result]);
  if (command.status === 'rejected') throw command.reason;
  if (event.status === 'rejected') throw event.reason;
  return command.value;
}

async function runInCancellationScope<R>(scope: CancellationScopeType, fn: () => Promise<R> | R): Promise<R> {
  return cancellationScopeStorage.run(scope, async () => await fn());
}

function currentCancellationScope(): CancellationScopeType {
  return cancellationScopeStorage.getStore() ?? 'cancellable';
}

function currentRuntime(): WorkflowRuntime {
  const runtime = workflowRuntimeStorage.getStore();
  if (!runtime) {
    throw new Error('workflow API called outside of a PostGrip workflow runtime');
  }
  return runtime;
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number | undefined, message: string): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0 || !Number.isFinite(timeoutMs)) return promise;
  return new Promise((resolve, reject) => {
    const cancelTimer = setBoundedTimeout(() => reject(ApplicationFailure.create({ message, type: 'TimeoutFailure' })), timeoutMs);
    promise.then(
      (value) => {
        cancelTimer();
        resolve(value);
      },
      (err) => {
        cancelTimer();
        reject(err);
      },
    );
  });
}
