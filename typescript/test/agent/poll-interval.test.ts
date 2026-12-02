import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_TIMER_DELAY_MS } from '../../src/agent/_lease.js';
import { resolvePollIntervalMs } from '../../src/agent/_poll_interval.js';
import { Agent } from '../../src/agent/agent.js';
import { Client, WorkflowHandle, WorkflowUpdateHandle } from '../../src/agent/client.js';
import type { Connection } from '../../src/agent/connection.js';

/** Every value that makes setTimeout fire after about 1 ms. */
const INVALID = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, MAX_TIMER_DELAY_MS + 1];

function pendingTask() {
  return { id: 'task-1', state: 'pending', type: 'workflow:wf', payload: { workflowId: 'wf-1' } };
}

function recordingConnection() {
  return {
    health: vi.fn(async () => ({ status: 'ok' })),
    pollTaskResponse: vi.fn(async () => ({})),
    enqueueTask: vi.fn(async () => pendingTask()),
    getTask: vi.fn(async () => pendingTask()),
    getTaskEvents: vi.fn(async () => []),
    getSandbox: vi.fn(async () => ({ id: 'sbx_1', observedState: 'provisioning' })),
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

describe('poll interval policy', () => {
  it('uses the fallback when the option is omitted', () => {
    expect(resolvePollIntervalMs(undefined, 1000)).toBe(1000);
    expect(resolvePollIntervalMs(null as unknown as undefined, 50)).toBe(50);
  });

  it('accepts positive intervals up to the platform timer limit', () => {
    expect(resolvePollIntervalMs(1, 1000)).toBe(1);
    expect(resolvePollIntervalMs(0.5, 1000)).toBe(0.5);
    expect(resolvePollIntervalMs(MAX_TIMER_DELAY_MS, 1000)).toBe(MAX_TIMER_DELAY_MS);
  });

  it('rejects intervals that would collapse to a 1 ms timer', () => {
    for (const value of [...INVALID, '5' as unknown as number]) {
      expect(() => resolvePollIntervalMs(value, 1000), String(value)).toThrow(TypeError);
    }
  });
});

describe('pollIntervalMs validation at the public boundary', () => {
  it('rejects an invalid Agent poll interval before polling', async () => {
    for (const pollIntervalMs of INVALID) {
      const connection = recordingConnection();
      await expect(
        Agent.create({
          connection: connection as unknown as Connection,
          taskQueue: 'default',
          workflows: {},
          pollIntervalMs,
        }),
        String(pollIntervalMs),
      ).rejects.toThrow(/pollIntervalMs must be a positive number/);
      expect(connection.health).not.toHaveBeenCalled();
      expect(connection.pollTaskResponse).not.toHaveBeenCalled();
    }
  });

  it('rejects an invalid workflow result poll interval before any request', async () => {
    for (const pollIntervalMs of INVALID) {
      const connection = recordingConnection();
      const client = new Client({ connection: connection as unknown as Connection });
      await expect(client.workflow.execute('wf', { pollIntervalMs }), String(pollIntervalMs)).rejects.toThrow(TypeError);
      const handle = new WorkflowHandle(connection as unknown as Connection, 'task-1', 'wf-1', 'wf');
      await expect(handle.result({ pollIntervalMs }), String(pollIntervalMs)).rejects.toThrow(TypeError);
      const update = new WorkflowUpdateHandle(connection as unknown as Connection, 'update-1');
      await expect(update.result({ pollIntervalMs }), String(pollIntervalMs)).rejects.toThrow(TypeError);
      // execute must not start a workflow it cannot wait for.
      expect(connection.enqueueTask).not.toHaveBeenCalled();
      expect(connection.getTask).not.toHaveBeenCalled();
    }
  });

  it('rejects an invalid event watch poll interval before any request', async () => {
    for (const pollIntervalMs of INVALID) {
      const connection = recordingConnection();
      const client = new Client({ connection: connection as unknown as Connection });
      const handle = new WorkflowHandle(connection as unknown as Connection, 'task-1', 'wf-1', 'wf');
      const update = new WorkflowUpdateHandle(connection as unknown as Connection, 'update-1');
      for (const watch of [
        client.task.watchEvents('task-1', { pollIntervalMs }),
        handle.watchEvents({ pollIntervalMs }),
        update.watchEvents({ pollIntervalMs }),
      ]) {
        await expect(watch.next(), String(pollIntervalMs)).rejects.toThrow(TypeError);
      }
      expect(connection.getTaskEvents).not.toHaveBeenCalled();
      expect(connection.getTask).not.toHaveBeenCalled();
    }
  });

  it('rejects an invalid sandbox wait poll interval before any request', async () => {
    for (const pollIntervalMs of INVALID) {
      const connection = recordingConnection();
      const client = new Client({ connection: connection as unknown as Connection });
      await expect(
        client.sandbox.waitUntilRunning('sbx_1', { pollIntervalMs }),
        String(pollIntervalMs),
      ).rejects.toThrow(TypeError);
      expect(connection.getSandbox).not.toHaveBeenCalled();
    }
  });

  it('keeps polling at a valid interval', async () => {
    const connection = recordingConnection();
    const agent = await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'default',
      workflows: {},
      pollIntervalMs: 20,
    });
    const controller = new AbortController();
    const running = agent.run({ signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await running;
    // Four concurrent loops polling every 20 ms for 100 ms: tens, not thousands.
    expect(connection.pollTaskResponse.mock.calls.length).toBeLessThan(60);
  });
});
