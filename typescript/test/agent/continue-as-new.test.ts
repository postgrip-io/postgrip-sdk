import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import type { Connection } from '../../src/agent/connection.js';
import { AgentAPIError } from '../../src/agent/errors.js';
import type { Task } from '../../src/agent/types.js';
import { continueAsNew } from '../../src/agent/workflow.js';

function expectedKey(taskId: string): string {
  return `continue-${createHash('sha256').update(taskId).digest('hex')}`;
}

function workflowTask(id = 'workflow-task-1', attempt = 1): Task {
  return {
    id,
    namespace: 'ns',
    queue: 'queue',
    type: 'workflow:Current',
    payload: { workflowType: 'Current', workflowId: 'old-workflow', runId: 'run-1', args: [] },
    state: 'leased',
    attempt,
    lease_timeout_seconds: 30,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  } as Task;
}

async function agentWith(connection: Record<string, unknown>, workflow: (...args: unknown[]) => Promise<unknown>): Promise<Agent> {
  const previousManagedRuntime = process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
  process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = 'true';
  try {
    return await Agent.create({
      connection: connection as unknown as Connection,
      taskQueue: 'queue',
      workflows: { Current: workflow },
      activities: {},
    });
  } finally {
    if (previousManagedRuntime == null) {
      delete process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
    } else {
      process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = previousManagedRuntime;
    }
  }
}

function fakeConnection(completeTask: (...args: unknown[]) => Promise<unknown>) {
  return {
    health: vi.fn(async () => ({ status: 'ok' })),
    heartbeatTask: vi.fn(async () => ({ state: 'leased' })),
    appendTaskEvent: vi.fn(async () => ({ id: 'event-1' })),
    getWorkflowHistory: vi.fn(async () => []),
    blockTask: vi.fn(async () => ({ state: 'blocked' })),
    failTask: vi.fn(async () => ({ state: 'failed' })),
    // The server answers a resend with the same key with the first successor.
    enqueueTask: vi.fn(async () => ({ id: 'successor-task', state: 'queued' })),
    completeTask: vi.fn(completeTask),
  };
}

const execute = (agent: Agent, task: Task) =>
  (agent as unknown as { executeTask(task: Task): Promise<void> }).executeTask(task);

describe('continue-as-new', () => {
  it('sends the successor under a key derived from the task ID and uses it as the default workflow ID', async () => {
    const connection = fakeConnection(async () => ({ state: 'succeeded' }));
    const agent = await agentWith(connection, async () => continueAsNew('Current', { args: [{ offset: 42 }] }));

    await execute(agent, workflowTask());

    const key = expectedKey('workflow-task-1');
    expect(connection.enqueueTask).toHaveBeenCalledOnce();
    const [request, options] = connection.enqueueTask.mock.calls[0] as unknown as [Record<string, any>, Record<string, unknown>];
    expect(options).toEqual({ idempotencyKey: key });
    expect(key.length).toBeLessThanOrEqual(128);
    expect(request.payload).toMatchObject({ workflowId: key, continuedFromWorkflowId: 'old-workflow', args: [{ offset: 42 }] });
    expect(connection.completeTask).toHaveBeenCalledWith('workflow-task-1', expect.any(String), expect.objectContaining({
      continue_as_new: expect.objectContaining({ workflow_id: key, task_id: 'successor-task' }),
    }));
  });

  it('keeps an explicit successor workflow ID and still keys the send by task ID', async () => {
    const connection = fakeConnection(async () => ({ state: 'succeeded' }));
    const agent = await agentWith(connection, async () => continueAsNew('Current', { workflowId: 'explicit-next' }));

    await execute(agent, workflowTask('workflow-task-2'));

    const [request, options] = connection.enqueueTask.mock.calls[0] as unknown as [Record<string, any>, Record<string, unknown>];
    expect(options).toEqual({ idempotencyKey: expectedKey('workflow-task-2') });
    expect(request.payload.workflowId).toBe('explicit-next');
  });

  it('resends the identical successor request and key when completion fails and the task is redelivered', async () => {
    let completions = 0;
    const connection = fakeConnection(async () => {
      completions += 1;
      if (completions === 1) {
        throw new AgentAPIError({
          status: 503, code: 'UNAVAILABLE', message: 'unavailable', method: 'POST',
          route: '/api/v1/agent/tasks/{taskId}/complete', responseBody: '{}',
        } as never);
      }
      return { state: 'succeeded' };
    });
    const agent = await agentWith(connection, async () => continueAsNew('Current', { args: ['state'] }));

    await execute(agent, workflowTask('workflow-task-3', 1)).catch(() => undefined);
    await execute(agent, workflowTask('workflow-task-3', 2));

    expect(connection.enqueueTask).toHaveBeenCalledTimes(2);
    const [first, second] = connection.enqueueTask.mock.calls as unknown as [unknown[], unknown[]];
    expect(second).toEqual(first);
    expect((first[1] as Record<string, unknown>).idempotencyKey).toBe(expectedKey('workflow-task-3'));
    expect(connection.completeTask).toHaveBeenCalledTimes(2);
  });

  function conflict(code: string): AgentAPIError {
    return new AgentAPIError({
      status: 409, code, message: 'conflict', method: 'POST', route: '/api/v1/tasks', responseBody: '{}', requestId: '',
    } as never);
  }

  it.each([
    { name: 'adopts the run a derived successor ID names on a workflow-ID conflict', code: 'CONFLICT', explicit: undefined, type: 'Current', adopted: true },
    { name: 'does not adopt a run of another type', code: 'CONFLICT', explicit: undefined, type: 'Other', adopted: false },
    { name: 'does not adopt on an idempotency conflict', code: 'IDEMPOTENCY_CONFLICT', explicit: undefined, type: 'Current', adopted: false },
    { name: 'never adopts an explicit successor ID', code: 'CONFLICT', explicit: 'explicit-next', type: 'Current', adopted: false },
  ])('$name', async ({ code, explicit, type, adopted }) => {
    const connection = {
      ...fakeConnection(async () => ({ state: 'succeeded' })),
      enqueueTask: vi.fn(async () => { throw conflict(code); }),
      getWorkflow: vi.fn(async (id: string) => ({ id, run_id: 'run-1', namespace: 'ns', type, queue: 'queue', task_id: 'first-successor-task', state: 'running' })),
    };
    const agent = await agentWith(connection, async () => continueAsNew('Current', explicit ? { workflowId: explicit } : {}));

    await execute(agent, workflowTask('workflow-task-4')).catch(() => undefined);

    const key = expectedKey('workflow-task-4');
    if (adopted) {
      expect(connection.getWorkflow).toHaveBeenCalledWith(key);
      expect(connection.completeTask).toHaveBeenCalledWith('workflow-task-4', expect.any(String), expect.objectContaining({
        continue_as_new: expect.objectContaining({ workflow_id: key, task_id: 'first-successor-task' }),
      }));
    } else {
      expect(connection.completeTask).not.toHaveBeenCalled();
      if (explicit || code !== 'CONFLICT') expect(connection.getWorkflow).not.toHaveBeenCalled();
    }
  });
});
