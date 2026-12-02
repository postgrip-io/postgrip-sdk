import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkflowReplay } from '../../src/agent/_replay.js';
import { Agent } from '../../src/agent/agent.js';
import type { Connection } from '../../src/agent/connection.js';
import type { Task, WorkflowHistoryEvent } from '../../src/agent/types.js';
import { defineQuery, defineUpdate, proxyActivities, setHandler, sleep, workflowInfo } from '../../src/agent/workflow.js';

// Completed updates apply at their recorded history position, and the clock steps there.

const SEEN: unknown[][] = [];
const setValue = defineUpdate<string, [string]>('set');
const status = defineQuery<string>('status');
const { A, report } = proxyActivities<{ A(): Promise<void>; report(value?: string): Promise<void> }>();

function now(): string {
  return workflowInfo().now.toISOString();
}

async function UpdatedWorkflow(): Promise<void> {
  let value = 'initial';
  setHandler(setValue, (next: string) => {
    SEEN.push(['handler', next, now()]);
    value = next;
    return next;
  });
  setHandler(status, () => value);
  SEEN.push(['before', value]);
  await A();
  SEEN.push(['after', value, now()]);
  // The next command depends on the update's state.
  await report(value);
}

/** Its handler reads no workflow API, so it also runs as an update task's live handler. */
async function RecordingWorkflow(): Promise<void> {
  setHandler(setValue, (next: string) => {
    SEEN.push(['handler', next]);
    return next;
  });
  await A();
  await report();
}

async function TimerUpdatedWorkflow(): Promise<void> {
  setHandler(setValue, (next: string) => {
    SEEN.push(['handler', next, now()]);
    return next;
  });
  await sleep(1000);
  SEEN.push(['fired', now()]);
}

async function UnregisteredWorkflow(): Promise<void> {
  await A();
  await report();
}

function event(type: string, taskId: string | undefined, createdAt: string, attributes: Record<string, unknown> = {}): WorkflowHistoryEvent {
  return { type, task_id: taskId, attributes, created_at: createdAt } as WorkflowHistoryEvent;
}

const START = event('WorkflowExecutionStarted', 'workflow-task', '2026-03-01T10:00:00Z');
const ACTIVITY_A = event('ActivityTaskScheduled', 'act-a', '2026-03-01T10:00:01Z', { activity_type: 'A' });
const ACCEPTED = event('WorkflowUpdateAccepted', 'update-1', '2026-03-01T10:00:02.500Z', { update_name: 'set', args: ['updated'] });
const COMPLETED = event('WorkflowUpdateCompleted', 'update-1', '2026-03-01T10:00:03Z', { update_name: 'set', args: ['updated'] });

const WORKFLOWS = { UpdatedWorkflow, RecordingWorkflow, TimerUpdatedWorkflow, UnregisteredWorkflow };
type WorkflowName = keyof typeof WORKFLOWS;

function workflowTask(workflowType: WorkflowName): Task {
  return {
    id: 'workflow-task', namespace: 'default', queue: 'default', type: `workflow:${workflowType}`,
    payload: { workflowType, workflowId: 'workflow-1', runId: 'run-1', args: [] },
    state: 'leased', attempt: 1, lease_timeout_seconds: 30,
    created_at: '2026-03-01T09:00:00Z', updated_at: '2026-03-01T09:00:00Z',
  } as Task;
}

function interactionTask(workflowType: WorkflowName, kind: 'query' | 'update', id: string, name: string, args: unknown[] = []): Task {
  return {
    ...workflowTask(workflowType),
    id,
    type: `${kind}:${workflowType}`,
    payload: { workflowId: 'workflow-1', workflowRunId: 'run-1', workflowType, [`${kind}Name`]: name, args },
  } as Task;
}

function connection(workflowType: WorkflowName, history: WorkflowHistoryEvent[], activityState = 'succeeded') {
  return {
    health: vi.fn(async () => ({ status: 'ok' })),
    configureAgentAuth: vi.fn(),
    getWorkflow: vi.fn(async () => ({ id: 'workflow-1', run_id: 'run-1', task_id: 'workflow-task', queue: 'default' })),
    getWorkflowHistory: vi.fn(async () => history),
    getTask: vi.fn(async (id: string) => (id === 'act-a'
      ? { id, state: activityState, result: { value: null } }
      : workflowTask(workflowType))),
    heartbeatTask: vi.fn(async () => ({})),
    appendTaskEvent: vi.fn(async () => ({ id: 'event-1' })),
    failTask: vi.fn(async (..._args: unknown[]) => ({})),
    completeTask: vi.fn(async (..._args: unknown[]) => ({})),
    blockTask: vi.fn(async (..._args: unknown[]) => ({})),
    enqueueTask: vi.fn(async (_request: { type: string; payload?: { args?: unknown[] } }) => ({})),
  };
}

async function dispatch(workflowType: WorkflowName, history: WorkflowHistoryEvent[], task = workflowTask(workflowType), activityState = 'succeeded') {
  const c = connection(workflowType, history, activityState);
  const previous = process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
  process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = 'true';
  let agent: Agent;
  try {
    agent = await Agent.create({ connection: c as unknown as Connection, taskQueue: 'default', workflows: WORKFLOWS });
  } finally {
    if (previous == null) delete process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
    else process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = previous;
  }
  await (agent as unknown as { executeTask(task: Task): Promise<void> }).executeTask(task);
  return c;
}

describe('update boundaries', () => {
  beforeEach(() => {
    SEEN.length = 0;
  });

  it('applies a completed update after the commands recorded before it, at its own time', async () => {
    const c = await dispatch('UpdatedWorkflow', [START, ACTIVITY_A, ACCEPTED, COMPLETED]);
    expect(c.failTask).not.toHaveBeenCalled();
    expect(SEEN).toEqual([
      ['before', 'initial'],
      ['handler', 'updated', '2026-03-01T10:00:02.500Z'],
      ['after', 'updated', '2026-03-01T10:00:02.500Z'],
    ]);
    expect(c.enqueueTask.mock.calls.map(([request]) => [request.type, request.payload?.args])).toEqual([['activity:report', ['updated']]]);
  });

  it('gives an update before a timer fire the same time whether or not the fire is recorded', async () => {
    const timer = event('TimerStarted', 'timer-1', '2026-03-01T10:00:01Z', { duration_ms: 1000 });
    const accepted = event('WorkflowUpdateAccepted', 'update-1', '2026-03-01T10:00:01.400Z', { update_name: 'set', args: ['x'] });
    const completed = event('WorkflowUpdateCompleted', 'update-1', '2026-03-01T10:00:01.600Z', { update_name: 'set', args: ['x'] });
    const fired = event('TimerFired', 'timer-1', '2026-03-01T10:00:02Z');

    const unfired = await dispatch('TimerUpdatedWorkflow', [START, timer, accepted, completed]);
    const beforeFire = [...SEEN];
    SEEN.length = 0;
    await dispatch('TimerUpdatedWorkflow', [START, timer, accepted, completed, fired]);

    expect(unfired.blockTask).toHaveBeenCalledTimes(1);
    expect(beforeFire).toEqual([['handler', 'x', '2026-03-01T10:00:01.400Z']]);
    expect(SEEN).toEqual([
      ['handler', 'x', '2026-03-01T10:00:01.400Z'],
      ['fired', '2026-03-01T10:00:02.000Z'],
    ]);
  });

  it('suspends before the next command while an update is pending', async () => {
    const c = await dispatch('UpdatedWorkflow', [START, ACTIVITY_A, ACCEPTED]);
    expect(c.enqueueTask).not.toHaveBeenCalled();
    expect(c.failTask).not.toHaveBeenCalled();
    expect(c.blockTask).toHaveBeenCalledWith('workflow-task', expect.any(String), expect.stringContaining('pending update set'));
  });

  it('fails a completed update reached before its handler was registered', async () => {
    const c = await dispatch('UnregisteredWorkflow', [START, ACTIVITY_A, ACCEPTED, COMPLETED]);
    expect(c.enqueueTask).not.toHaveBeenCalled();
    expect(c.failTask).toHaveBeenCalledWith('workflow-task', expect.any(String), expect.stringContaining('before its handler was registered'), expect.objectContaining({
      failure: expect.objectContaining({ type: 'WorkflowDeterminismViolation' }),
    }));
  });

  it('lets a query observe an update recorded after a running activity', async () => {
    const c = await dispatch('UpdatedWorkflow', [START, ACTIVITY_A, ACCEPTED, COMPLETED], interactionTask('UpdatedWorkflow', 'query', 'query-task', 'status'), 'running');
    expect(c.failTask).not.toHaveBeenCalled();
    expect(c.completeTask).toHaveBeenCalledWith('query-task', expect.any(String), expect.objectContaining({ value: 'updated' }));
  });

  it('replays earlier updates in an update task and stops at its own boundary', async () => {
    const second = event('WorkflowUpdateAccepted', 'update-2', '2026-03-01T10:00:04Z', { update_name: 'set', args: ['second'] });
    const c = await dispatch('RecordingWorkflow', [START, ACTIVITY_A, ACCEPTED, COMPLETED, second], interactionTask('RecordingWorkflow', 'update', 'update-2', 'set', ['second']));
    expect(c.enqueueTask).not.toHaveBeenCalled();
    expect(c.failTask).not.toHaveBeenCalled();
    expect(c.completeTask).toHaveBeenCalledWith('update-2', expect.any(String), expect.objectContaining({ value: 'second' }));
    expect(SEEN).toEqual([['handler', 'updated'], ['handler', 'second']]);
  });
});

describe('update boundaries and cancellation', () => {
  it('does not observe a cancellation before an earlier update applies', () => {
    const replay = new WorkflowReplay([START, ACCEPTED, COMPLETED, event('WorkflowCancellationRequested', undefined, '2026-03-01T10:00:05Z')]);
    expect(replay.isCancellationRequested()).toBe(false);
    expect(replay.consumeUpdate('update-1')).toBe(true);
    expect(replay.isCancellationRequested()).toBe(true);
  });
});
