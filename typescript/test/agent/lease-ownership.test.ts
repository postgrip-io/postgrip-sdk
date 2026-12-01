import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { activityInfo, heartbeat, milestone as activityMilestone, stdout } from '../../src/agent/activity.js';
import type { Connection } from '../../src/agent/connection.js';
import { AgentAPIError, CancelledFailure } from '../../src/agent/errors.js';
import type { Task } from '../../src/agent/types.js';
import { proxyActivities } from '../../src/agent/workflow.js';

// A one-second lease renews after 500 ms; the work below outlives that renewal.
const LEASE_SECONDS = 1;
const WORK_MS = 900;

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    namespace: 'default',
    queue: 'default',
    type: 'activity:work',
    payload: { activityType: 'work', args: [] },
    state: 'leased',
    attempt: 1,
    lease_timeout_seconds: LEASE_SECONDS,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  } as Task;
}

function notLeased(): AgentAPIError {
  return new AgentAPIError({
    status: 409,
    code: 'CONFLICT',
    message: 'task is not leased by agent',
    requestId: 'req-1',
    method: 'POST',
    route: '/api/v1/agent/tasks/{id}/heartbeat',
    responseBody: JSON.stringify({ code: 'CONFLICT', message: 'task is not leased by agent', requestId: 'req-1' }),
  });
}

function lostLeaseConnection() {
  return {
    health: vi.fn(async () => ({ status: 'ok' })),
    heartbeatTask: vi.fn(async () => {
      throw notLeased();
    }),
    appendTaskEvent: vi.fn(async () => ({ id: 'event-1' })),
    getWorkflowHistory: vi.fn(async () => []),
    enqueueTask: vi.fn(async () => task({ id: 'command-1', state: 'queued' })),
    completeTask: vi.fn(async () => task({ state: 'succeeded' })),
    failTask: vi.fn(async () => task({ state: 'failed' })),
    blockTask: vi.fn(async () => task({ state: 'blocked' })),
  };
}

/** Waits for `ms`, or until `signal` aborts. */
function waitFor(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve(true);
    }, { once: true });
  });
}

let previousManagedRuntime: string | undefined;

beforeEach(() => {
  previousManagedRuntime = process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
  process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = 'true';
});

afterEach(() => {
  if (previousManagedRuntime == null) {
    delete process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
  } else {
    process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = previousManagedRuntime;
  }
});

async function execute(agent: Agent, leased: Task): Promise<void> {
  await (agent as unknown as { executeTask(task: Task): Promise<void> }).executeTask(leased);
}

describe('TypeScript Agent lease ownership', () => {
  it('cancels an activity and reports nothing once its lease is lost', async () => {
    const connection = lostLeaseConnection();
    const outcome: { aborted?: boolean; heartbeatError?: unknown } = {};
    const agent = await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'default',
      workflows: {},
      activities: {
        async work(): Promise<string> {
          const signal = activityInfo().cancellationSignal;
          outcome.aborted = await waitFor(WORK_MS, signal);
          const heartbeatsBefore = connection.heartbeatTask.mock.calls.length;
          outcome.heartbeatError = await heartbeat().then(() => undefined, (err: unknown) => err);
          // The lost lease answers locally; no further request is sent.
          expect(connection.heartbeatTask.mock.calls.length).toBe(heartbeatsBefore);
          return 'done';
        },
      },
    });

    await execute(agent, task());

    expect(outcome.aborted).toBe(true);
    expect(outcome.heartbeatError).toBeInstanceOf(CancelledFailure);
    expect(connection.heartbeatTask).toHaveBeenCalledOnce();
    expect(connection.completeTask).not.toHaveBeenCalled();
    expect(connection.failTask).not.toHaveBeenCalled();
    expect(connection.appendTaskEvent).not.toHaveBeenCalledWith(
      'task-1',
      expect.any(String),
      expect.objectContaining({ kind: 'completed' }),
    );
  });

  it('stops a workflow from scheduling commands or reporting once its lease is lost', async () => {
    const connection = lostLeaseConnection();
    const { work } = proxyActivities<{ work(): Promise<string> }>({});
    const pause = () => waitFor(WORK_MS);
    const agent = await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'default',
      workflows: {
        async Example(): Promise<string> {
          await pause();
          return work();
        },
      },
    });

    await execute(agent, task({
      id: 'workflow-task-1',
      type: 'workflow:Example',
      payload: { workflowType: 'Example', workflowId: 'workflow-1', runId: 'run-1', args: [] },
    }));

    expect(connection.heartbeatTask).toHaveBeenCalledOnce();
    expect(connection.enqueueTask).not.toHaveBeenCalled();
    expect(connection.blockTask).not.toHaveBeenCalled();
    expect(connection.completeTask).not.toHaveBeenCalled();
    expect(connection.failTask).not.toHaveBeenCalled();
  });

  it('sends no activity output once the lease is lost', async () => {
    const connection = lostLeaseConnection();
    const agent = await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'default',
      workflows: {},
      activities: {
        async work(): Promise<string> {
          await waitFor(WORK_MS, activityInfo().cancellationSignal);
          await stdout('cleaning up\n');
          await activityMilestone('cleanup');
          return 'done';
        },
      },
    });

    await execute(agent, task());

    const kinds = connection.appendTaskEvent.mock.calls.map((call) => (call as unknown[])[2] as { kind: string });
    expect(kinds.map((event) => event.kind)).toEqual(['started']);
  });

  it('does not complete after a lease lost while the completed event is in flight', async () => {
    const connection = lostLeaseConnection();
    connection.appendTaskEvent.mockImplementation(async (...args: unknown[]) => {
      const event = args[2] as { kind: string };
      // The renewal at 500 ms is answered while this event is pending.
      if (event.kind === 'completed') await waitFor(650);
      return { id: 'event-1' };
    });
    const agent = await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'default',
      workflows: {},
      activities: {
        async work(): Promise<string> {
          await waitFor(400);
          return 'done';
        },
      },
    });

    await execute(agent, task());

    expect(connection.heartbeatTask).toHaveBeenCalledOnce();
    expect(connection.completeTask).not.toHaveBeenCalled();
    expect(connection.failTask).not.toHaveBeenCalled();
  });

  it('does not start a workflow whose lease is lost while its history loads', async () => {
    const connection = lostLeaseConnection();
    connection.getWorkflowHistory.mockImplementation(async () => {
      // The renewal at 500 ms is answered while history is loading.
      await waitFor(650);
      return [];
    });
    const started = vi.fn();
    const agent = await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'default',
      workflows: {
        async Example(): Promise<string> {
          started();
          return 'done';
        },
      },
    });

    await execute(agent, task({
      id: 'workflow-task-1',
      type: 'workflow:Example',
      payload: { workflowType: 'Example', workflowId: 'workflow-1', runId: 'run-1', args: [] },
    }));

    expect(started).not.toHaveBeenCalled();
    expect(connection.appendTaskEvent).not.toHaveBeenCalled();
    expect(connection.completeTask).not.toHaveBeenCalled();
  });

  it('keeps running and reporting when a renewal fails transiently', async () => {
    const connection = {
      ...lostLeaseConnection(),
      heartbeatTask: vi.fn(async () => {
        throw new Error('connection reset');
      }),
    };
    const agent = await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'default',
      workflows: {},
      activities: {
        async work(): Promise<string> {
          const signal = activityInfo().cancellationSignal;
          expect(await waitFor(WORK_MS, signal)).toBe(false);
          return 'done';
        },
      },
    });

    await execute(agent, task());

    expect(connection.heartbeatTask).toHaveBeenCalled();
    expect(connection.completeTask).toHaveBeenCalledWith('task-1', expect.any(String), expect.objectContaining({ value: 'done' }));
  });
});
