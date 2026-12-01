import { AsyncLocalStorage } from 'node:async_hooks';

import { milestoneEvent } from './_events.js';
import { CancelledFailure, isTerminalTaskMutation } from './errors.js';

interface ActivityRuntime {
  taskId: string;
  activityType: string;
  /** Aborted when the Agent loses this task's lease. */
  signal: AbortSignal;
  heartbeat: (details?: Record<string, unknown>) => Promise<void>;
  emit: (event: ActivityEventInput) => Promise<void>;
}

const activityRuntimeStorage = new AsyncLocalStorage<ActivityRuntime>();

export interface ActivityInfo {
  taskId: string;
  activityType: string;
  /**
   * Aborted when the Agent learns that it no longer holds this task's lease:
   * the task was cancelled, ended or leased to another Agent. The Agent then
   * reports nothing for the task, so stop work and return or throw promptly.
   */
  cancellationSignal: AbortSignal;
}

export interface MilestoneOptions {
  index?: number;
  total?: number;
  status?: 'started' | 'completed' | 'failed' | 'skipped';
  details?: Record<string, unknown>;
}

export interface ActivityOutputOptions {
  stage?: string;
  message?: string;
  details?: Record<string, unknown>;
}

export interface ActivityEventInput {
  kind: 'milestone' | 'progress' | 'stdout' | 'stderr';
  stage?: string;
  message?: string;
  stream?: 'stdout' | 'stderr';
  data?: string;
  details?: Record<string, unknown>;
}

export function activityInfo(): ActivityInfo {
  const runtime = currentActivityRuntime();
  return {
    taskId: runtime.taskId,
    activityType: runtime.activityType,
    cancellationSignal: runtime.signal,
  };
}

export async function heartbeat(details?: Record<string, unknown>): Promise<void> {
  const runtime = currentActivityRuntime();
  if (runtime.signal.aborted) {
    throw new CancelledFailure('activity cancellation requested');
  }
  try {
    await runtime.heartbeat(details);
  } catch (err) {
    if (isTerminalTaskMutation(err)) {
      throw new CancelledFailure('activity cancellation requested');
    }
    throw err;
  }
}

export async function milestone(name: string, options: MilestoneOptions = {}): Promise<void> {
  await currentActivityRuntime().emit(milestoneEvent(name, options));
}

export async function stdout(data: string, options: ActivityOutputOptions = {}): Promise<void> {
  await emitOutput('stdout', data, options);
}

export async function stderr(data: string, options: ActivityOutputOptions = {}): Promise<void> {
  await emitOutput('stderr', data, options);
}

export async function runInActivityRuntime<R>(runtime: ActivityRuntime, fn: () => Promise<R> | R): Promise<R> {
  return activityRuntimeStorage.run(runtime, async () => fn());
}

async function emitOutput(stream: 'stdout' | 'stderr', data: string, options: ActivityOutputOptions): Promise<void> {
  await currentActivityRuntime().emit({
    kind: stream,
    stage: options.stage ?? 'activity',
    message: options.message,
    stream,
    data,
    details: options.details,
  });
}

function currentActivityRuntime(): ActivityRuntime {
  const runtime = activityRuntimeStorage.getStore();
  if (!runtime) {
    throw new Error('activity API called outside of a PostGrip activity runtime');
  }
  return runtime;
}
