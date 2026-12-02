import { describe, expect, it, vi } from 'vitest';
import { MAX_TIMER_DELAY_MS } from '../../src/agent/_lease.js';
import { resolveWaitTimeoutMs } from '../../src/agent/_wait_timeout.js';
import { Client, WorkflowHandle, WorkflowUpdateHandle } from '../../src/agent/client.js';
import type { Connection } from '../../src/agent/connection.js';
import { TimeoutFailure } from '../../src/agent/errors.js';

/** Values that never expire (NaN), are already past, or overflow the timer limit. */
const INVALID = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, MAX_TIMER_DELAY_MS + 1];

function pendingTask() {
  return { id: 'task-1', state: 'pending', type: 'workflow:wf', payload: { workflowId: 'wf-1' } };
}

function recordingConnection() {
  return {
    enqueueTask: vi.fn(async () => pendingTask()),
    getTask: vi.fn(async () => pendingTask()),
    getSandbox: vi.fn(async () => ({ id: 'sbx_1', observedState: 'provisioning' })),
  };
}

describe('wait timeout policy', () => {
  it('uses the fallback when the option is omitted', () => {
    expect(resolveWaitTimeoutMs(undefined)).toBeUndefined();
    expect(resolveWaitTimeoutMs(null as unknown as undefined)).toBeUndefined();
    expect(resolveWaitTimeoutMs(undefined, 120_000)).toBe(120_000);
  });

  it('accepts positive timeouts up to the platform timer limit', () => {
    expect(resolveWaitTimeoutMs(1)).toBe(1);
    expect(resolveWaitTimeoutMs(0.5, 120_000)).toBe(0.5);
    expect(resolveWaitTimeoutMs(MAX_TIMER_DELAY_MS)).toBe(MAX_TIMER_DELAY_MS);
  });

  it('rejects timeouts that never expire, have already passed or overflow the timer', () => {
    for (const value of [...INVALID, '5' as unknown as number]) {
      expect(() => resolveWaitTimeoutMs(value), String(value)).toThrow(TypeError);
      expect(() => resolveWaitTimeoutMs(value, 120_000), String(value)).toThrow(/timeoutMs must be a positive number/);
    }
  });
});

describe('timeoutMs validation at the public boundary', () => {
  it('rejects an invalid workflow result timeout before any request', async () => {
    for (const timeoutMs of INVALID) {
      const connection = recordingConnection();
      const client = new Client({ connection: connection as unknown as Connection });
      await expect(client.workflow.execute('wf', { timeoutMs }), String(timeoutMs)).rejects.toThrow(TypeError);
      const handle = new WorkflowHandle(connection as unknown as Connection, 'task-1', 'wf-1', 'wf');
      await expect(handle.result({ timeoutMs }), String(timeoutMs)).rejects.toThrow(TypeError);
      const update = new WorkflowUpdateHandle(connection as unknown as Connection, 'update-1');
      await expect(update.result({ timeoutMs }), String(timeoutMs)).rejects.toThrow(TypeError);
      // execute must not start a workflow it cannot wait for.
      expect(connection.enqueueTask).not.toHaveBeenCalled();
      expect(connection.getTask).not.toHaveBeenCalled();
    }
  });

  it('rejects an invalid sandbox wait timeout before any request', async () => {
    for (const timeoutMs of INVALID) {
      const connection = recordingConnection();
      const client = new Client({ connection: connection as unknown as Connection });
      await expect(client.sandbox.waitUntilRunning('sbx_1', { timeoutMs }), String(timeoutMs)).rejects.toThrow(
        /timeoutMs must be a positive number/,
      );
      expect(connection.getSandbox).not.toHaveBeenCalled();
    }
  });

  it('still times out a wait with a valid timeout', async () => {
    const connection = recordingConnection();
    const handle = new WorkflowHandle(connection as unknown as Connection, 'task-1', 'wf-1', 'wf');
    await expect(handle.result({ timeoutMs: 1, pollIntervalMs: 5 })).rejects.toThrow(TimeoutFailure);
    const update = new WorkflowUpdateHandle(connection as unknown as Connection, 'update-1');
    await expect(update.result({ timeoutMs: 1, pollIntervalMs: 5 })).rejects.toThrow(TimeoutFailure);
    const client = new Client({ connection: connection as unknown as Connection });
    await expect(client.sandbox.waitUntilRunning('sbx_1', { timeoutMs: 1, pollIntervalMs: 5 })).rejects.toThrow(
      /was not running within 1ms/,
    );
  });
});
