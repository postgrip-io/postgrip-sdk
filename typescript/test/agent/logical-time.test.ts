import { describe, expect, it, vi } from 'vitest';
import { logicalTime, WorkflowReplay } from '../../src/agent/_replay.js';
import { Agent } from '../../src/agent/agent.js';
import type { Connection } from '../../src/agent/connection.js';
import type { Task, WorkflowHistoryEvent } from '../../src/agent/types.js';
import { defineQuery, proxyActivities, setHandler, sleep, validateWorkflowSandbox, workflowInfo } from '../../src/agent/workflow.js';

function event(type: string, taskId: string | undefined, createdAt: string, attributes: Record<string, unknown> = {}): WorkflowHistoryEvent {
  return { type, task_id: taskId, attributes, created_at: createdAt } as WorkflowHistoryEvent;
}

const HISTORY = [
  event('WorkflowExecutionStarted', 'workflow-task', '2026-03-01T10:00:00.123456789Z'),
  event('ActivityTaskScheduled', 'act-1', '2026-03-01T10:00:01.5Z', { activity_type: 'prepare' }),
  event('WorkflowSignaled', undefined, '2026-03-01T10:00:30Z', { signal_name: 'ignored' }),
  event('TimerStarted', 'tmr-1', '2026-03-01T10:00:02Z', { duration_ms: 3_600_000 }),
  event('TimerFired', 'tmr-1', '2026-03-01T11:00:02.250+00:00'),
];

const SEEN: string[] = [];
const answer = defineQuery<string[]>('answer');
const { prepare, report } = proxyActivities<{ prepare(): Promise<void>; report(at: string): Promise<void> }>();

function record(): string {
  const value = workflowInfo().now.toISOString();
  SEEN.push(value);
  return value;
}

async function ClockWorkflow(): Promise<void> {
  const seen: string[] = [];
  setHandler(answer, () => seen);
  seen.push(record());
  await prepare();
  seen.push(record());
  await sleep(3_600_000);
  // The next command depends on logical time.
  await report(record());
}

function task(createdAt = '2026-03-01T09:00:00Z', overrides: Partial<Task> = {}): Task {
  return {
    id: 'workflow-task', namespace: 'default', queue: 'default', type: 'workflow:ClockWorkflow',
    payload: { workflowType: 'ClockWorkflow', workflowId: 'workflow-1', runId: 'run-1', args: [] },
    state: 'leased', attempt: 1, lease_timeout_seconds: 30, created_at: createdAt, updated_at: createdAt,
    ...overrides,
  } as Task;
}

function connection(history: WorkflowHistoryEvent[], sourceCreatedAt = '2026-03-01T09:00:00Z') {
  return {
    health: vi.fn(async () => ({ status: 'ok' })),
    configureAgentAuth: vi.fn(),
    getWorkflow: vi.fn(async () => ({ id: 'workflow-1', run_id: 'run-1', task_id: 'workflow-task', queue: 'default' })),
    getWorkflowHistory: vi.fn(async () => history),
    getTask: vi.fn(async (id: string) => (id === 'act-1'
      ? { id, state: 'succeeded', result: { value: null } }
      : { id, payload: { args: [] }, created_at: sourceCreatedAt })),
    heartbeatTask: vi.fn(async () => ({})),
    appendTaskEvent: vi.fn(async () => ({ id: 'event-1' })),
    failTask: vi.fn(async () => ({})),
    completeTask: vi.fn(async () => ({})),
    blockTask: vi.fn(async () => ({})),
    enqueueTask: vi.fn(async (_request: { type: string; payload?: { args?: unknown[] } }) => ({})),
  };
}

async function dispatch(c: ReturnType<typeof connection>, t: Task): Promise<void> {
  const previous = process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
  process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = 'true';
  let agent: Agent;
  try {
    agent = await Agent.create({ connection: c as unknown as Connection, taskQueue: 'default', workflows: { ClockWorkflow } });
  } finally {
    if (previous == null) delete process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
    else process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = previous;
  }
  await (agent as unknown as { executeTask(task: Task): Promise<void> }).executeTask(t);
}

async function run(history: WorkflowHistoryEvent[], t = task()) {
  SEEN.length = 0;
  const c = connection(history);
  await dispatch(c, t);
  const commands = c.enqueueTask.mock.calls.map(([request]) => ({ type: request.type, args: request.payload?.args }));
  return { seen: [...SEEN], commands, failTask: c.failTask };
}

describe('workflow logical time', () => {
  it('yields the same time and commands when the same history is redelivered', async () => {
    const first = await run(HISTORY);
    await new Promise((resolve) => setTimeout(resolve, 5)); // a later redelivery
    const second = await run(HISTORY);
    expect(first.failTask).not.toHaveBeenCalled();
    expect(first.seen).toEqual(['2026-03-01T10:00:00.123Z', '2026-03-01T10:00:01.500Z', '2026-03-01T11:00:02.250Z']);
    expect(second.seen).toEqual(first.seen);
    expect(first.commands).toEqual([{ type: 'activity:report', args: ['2026-03-01T11:00:02.250Z'] }]);
    expect(second.commands).toEqual(first.commands);
  });

  it('falls back to the workflow task creation time without a start event', async () => {
    const { seen } = await run([], task('2026-03-01T10:30:00.987654+01:00'));
    expect(seen).toEqual(['2026-03-01T09:30:00.987Z']);
  });

  it('reports the zero instant shared with Go and Python without any start time', async () => {
    const { seen } = await run([], task('not a timestamp'));
    expect(seen).toEqual(['0001-01-01T00:00:00.000Z']);
  });

  it('gives query replay the values the workflow observed, falling back to the source task', async () => {
    const query = (history: WorkflowHistoryEvent[]) => {
      const c = connection(history, '2026-03-01T07:00:00.0019Z');
      return { c, done: dispatch(c, task(undefined, {
        id: 'query-task', type: 'query:ClockWorkflow',
        payload: { workflowId: 'workflow-1', workflowRunId: 'run-1', workflowType: 'ClockWorkflow', queryName: 'answer', args: [] },
      })) };
    };
    const recorded = query(HISTORY);
    await recorded.done;
    expect(recorded.c.completeTask).toHaveBeenCalledWith('query-task', expect.any(String), expect.objectContaining({
      value: ['2026-03-01T10:00:00.123Z', '2026-03-01T10:00:01.500Z'],
    }));
    const fallback = query([]);
    await fallback.done;
    expect(fallback.c.completeTask).toHaveBeenCalledWith('query-task', expect.any(String), expect.objectContaining({
      value: ['2026-03-01T07:00:00.001Z'],
    }));
  });
});

describe('workflow sandbox', () => {
  it('points wall-clock reads at workflowInfo().now', () => {
    async function WallClockWorkflow(): Promise<number> {
      return Date.now();
    }
    expect(() => validateWorkflowSandbox(WallClockWorkflow)).toThrow(
      'Date.now() is not allowed, use workflowInfo().now for workflow time, or an activity for wall time',
    );
  });
});

describe('replay clock', () => {
  it('parses RFC 3339 timestamps of any precision as UTC milliseconds', () => {
    expect(logicalTime('2026-03-01T10:00:00.123456789+02:00')).toBe(Date.UTC(2026, 2, 1, 8, 0, 0, 123));
    expect(logicalTime('2026-03-01T08:00:00.9z')).toBe(Date.UTC(2026, 2, 1, 8, 0, 0, 900));
    expect(logicalTime('2026-03-01T08:00:00')).toBe(Date.UTC(2026, 2, 1, 8, 0, 0));
    expect(logicalTime('2026-03-01 08:00:00.0019-01:30')).toBe(Date.UTC(2026, 2, 1, 9, 30, 0, 1));
    expect(logicalTime('yesterday')).toBeUndefined();
    expect(logicalTime(undefined)).toBeUndefined();
  });

  it('moves only to consumed commands, resolved fires and the observed cancellation', () => {
    const replay = new WorkflowReplay([
      event('WorkflowExecutionStarted', undefined, '2026-03-01T08:00:10Z'),
      event('ActivityTaskScheduled', 'act-1', '2026-03-01T08:00:05Z', { activity_type: 'A' }),
      event('ActivityTaskCompleted', 'act-1', '2026-03-01T08:00:20Z'),
      event('TimerStarted', 'tmr-1', '2026-03-01T08:00:21Z', { duration_ms: 1 }),
      event('TimerFired', 'tmr-1', '2026-03-01T08:00:22.0019Z'),
      event('WorkflowCancellationRequested', undefined, '2026-03-01T08:00:30Z'),
    ], {}, '2020-01-01T00:00:00Z');
    const clock = () => replay.now()?.toISOString();
    expect(clock()).toBe('2026-03-01T08:00:10.000Z');
    replay.nextActivity('A');
    // Never backwards; activity completion does not move it.
    expect(clock()).toBe('2026-03-01T08:00:10.000Z');
    const started = replay.nextTimer(1);
    expect(clock()).toBe('2026-03-01T08:00:21.000Z');
    replay.observeTimerFired(started as WorkflowHistoryEvent);
    expect(clock()).toBe('2026-03-01T08:00:22.001Z');
    expect(replay.isCancellationRequested()).toBe(true);
    expect(clock()).toBe('2026-03-01T08:00:30.000Z');
  });

  it('returns a new Date on every read', () => {
    const replay = new WorkflowReplay([], {}, '2026-03-01T08:00:00Z');
    const first = replay.now() as Date;
    first.setUTCFullYear(1999);
    expect(replay.now()?.toISOString()).toBe('2026-03-01T08:00:00.000Z');
  });
});
