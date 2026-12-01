import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activityTimeoutMs, leaseRenewalIntervalMs, MAX_TIMER_DELAY_MS, setBoundedTimeout } from '../../src/agent/_lease.js';
import { Agent } from '../../src/agent/agent.js';
import type { Connection } from '../../src/agent/connection.js';
import type { Task } from '../../src/agent/types.js';

function activityTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'activity-task-1',
    namespace: 'default',
    queue: 'default',
    type: 'activity:work',
    payload: { activityType: 'work', args: [] },
    state: 'leased',
    attempt: 1,
    lease_timeout_seconds: 30,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
    ...overrides,
  } as Task;
}

function recordingConnection() {
  return {
    health: vi.fn(async () => ({ status: 'ok' })),
    heartbeatTask: vi.fn(async () => activityTask()),
    appendTaskEvent: vi.fn(async () => ({ id: 'event-1' })),
    completeTask: vi.fn(async () => activityTask({ state: 'succeeded' })),
    failTask: vi.fn(async () => activityTask({ state: 'failed' })),
  };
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

async function runActivity(connection: ReturnType<typeof recordingConnection>, task: Task, activity: () => Promise<unknown>) {
  const agent = await Agent.create({
    connection: connection as unknown as Connection,
    taskQueue: 'default',
    workflows: {},
    activities: { work: activity },
  });
  await (agent as unknown as { executeTask(task: Task): Promise<void> }).executeTask(task);
}

describe('lease timing policy', () => {
  it('renews at a third of the lease within platform bounds', () => {
    expect(leaseRenewalIntervalMs(30)).toBe(10_000);
    expect(leaseRenewalIntervalMs(1)).toBe(500);
    expect(leaseRenewalIntervalMs(7_000_000)).toBe(MAX_TIMER_DELAY_MS);
    expect(leaseRenewalIntervalMs(Number.MAX_VALUE)).toBe(MAX_TIMER_DELAY_MS);
  });

  it('uses the default lease for unusable lease timeouts', () => {
    for (const lease of [undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(leaseRenewalIntervalMs(lease)).toBe(10_000);
    }
  });

  it('derives activity timeouts only from positive finite leases', () => {
    expect(activityTimeoutMs(30)).toBe(30_000);
    expect(activityTimeoutMs(2_592_000)).toBe(2_592_000_000);
    for (const lease of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE]) {
      expect(activityTimeoutMs(lease)).toBeUndefined();
    }
  });

  it('re-arms long timers in bounded steps', () => {
    vi.useFakeTimers();
    try {
      const callback = vi.fn();
      setBoundedTimeout(callback, MAX_TIMER_DELAY_MS * 2 + 10);
      vi.advanceTimersByTime(MAX_TIMER_DELAY_MS);
      expect(callback).not.toHaveBeenCalled();
      vi.advanceTimersByTime(MAX_TIMER_DELAY_MS);
      expect(callback).not.toHaveBeenCalled();
      vi.advanceTimersByTime(10);
      expect(callback).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending long timer', () => {
    vi.useFakeTimers();
    try {
      const callback = vi.fn();
      const cancel = setBoundedTimeout(callback, MAX_TIMER_DELAY_MS + 1);
      vi.advanceTimersByTime(MAX_TIMER_DELAY_MS);
      cancel();
      vi.advanceTimersByTime(10);
      expect(callback).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a NaN delay', () => {
    expect(() => setBoundedTimeout(() => undefined, Number.NaN)).toThrow(RangeError);
  });
});

describe('TypeScript Agent lease renewal bounds', () => {
  // 7,000,000 s / 3 exceeds setTimeout's 2^31-1 ms limit, which Node clamps to 1 ms.
  it('does not renew in a hot loop when the lease exceeds the timer limit', async () => {
    const connection = {
      ...recordingConnection(),
      getWorkflowHistory: vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return [];
      }),
    };
    const agent = await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'default',
      workflows: { Example: async () => 'done' },
    });
    await (agent as unknown as { executeTask(task: Task): Promise<void> }).executeTask(activityTask({
      id: 'workflow-task-1',
      type: 'workflow:Example',
      payload: { workflowType: 'Example', workflowId: 'workflow-1', runId: 'run-1', args: [] },
      lease_timeout_seconds: 7_000_000,
    }));
    expect(connection.heartbeatTask).not.toHaveBeenCalled();
    expect(connection.completeTask).toHaveBeenCalledOnce();
  });

  // A 30-day start-to-close timeout is encoded as a 2,592,000 s lease.
  it('does not time out an activity immediately when its lease exceeds the timer limit', async () => {
    const connection = recordingConnection();
    await runActivity(connection, activityTask({ lease_timeout_seconds: 2_592_000 }), async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return 'done';
    });
    expect(connection.failTask).not.toHaveBeenCalled();
    expect(connection.completeTask).toHaveBeenCalledWith(
      'activity-task-1',
      expect.any(String),
      expect.objectContaining({ value: 'done' }),
    );
  });

  it('never arms a lease timer beyond the platform limit', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const connection = recordingConnection();
      await runActivity(connection, activityTask({ lease_timeout_seconds: 9_000_000 }), async () => 'done');
      const delays = setTimeoutSpy.mock.calls.map((call) => call[1] ?? 0);
      expect(delays.every((ms) => Number.isFinite(ms) && ms >= 0 && ms <= MAX_TIMER_DELAY_MS)).toBe(true);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});
