import { describe, expect, it, vi } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { Connection } from '../../src/agent/connection.js';
import { HistoryLimitError } from '../../src/agent/errors.js';
import type { Task } from '../../src/agent/types.js';

/** A cursor chain that never ends: every page has `eventsPerPage` events and a fresh cursor. */
function endlessHistory(eventsPerPage: number, requests: URL[], historyLimits?: { maxEvents?: number; maxPages?: number }): Connection {
  return Connection.create({
    baseUrl: 'https://agent.example.test',
    historyLimits,
    fetch: vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      requests.push(url);
      const page = requests.length;
      const items = Array.from({ length: eventsPerPage }, (_, i) => ({ id: `event-${page}-${i}` }));
      return Response.json({ items, nextCursor: `cursor-${page}` });
    }),
  });
}

describe('history limits', () => {
  it('stops a walk at the page limit with a typed error', async () => {
    const requests: URL[] = [];
    const connection = endlessHistory(0, requests, { maxPages: 4 });

    const error = await connection.getWorkflowHistory('workflow-1').catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HistoryLimitError);
    expect(error).toMatchObject({ limit: 'pages', maximum: 4 });
    expect(requests).toHaveLength(4);
  });

  it('stops a walk at the event limit before yielding the page past it', async () => {
    const requests: URL[] = [];
    const connection = endlessHistory(3, requests, { maxEvents: 7 });
    const visited: unknown[] = [];

    const error = await (async () => {
      for await (const event of connection.iterateTaskEvents('task-1')) visited.push(event);
    })().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(HistoryLimitError);
    expect(error).toMatchObject({ limit: 'events', maximum: 7 });
    expect(visited).toHaveLength(6);
    expect(requests).toHaveLength(3);
    await expect(connection.getTaskEvents('task-1')).rejects.toBeInstanceOf(HistoryLimitError);
  });

  it('accepts a chain exactly at its limits', async () => {
    const connection = Connection.create({
      baseUrl: 'https://agent.example.test',
      historyLimits: { maxEvents: 4, maxPages: 2 },
      fetch: vi.fn<typeof fetch>(async (input) => {
        const cursor = new URL(String(input)).searchParams.get('cursor');
        return cursor == null
          ? Response.json({ items: [{ id: 'a' }, { id: 'b' }], nextCursor: 'cursor-1' })
          : Response.json({ items: [{ id: 'c' }, { id: 'd' }] });
      }),
    });

    await expect(connection.getWorkflowHistory('workflow-1')).resolves.toHaveLength(4);
  });

  it('still rejects a repeated cursor', async () => {
    const connection = Connection.create({
      baseUrl: 'https://agent.example.test',
      fetch: vi.fn<typeof fetch>(async () => Response.json({ items: [], nextCursor: 'same' })),
    });

    await expect(connection.getWorkflowHistory('workflow-1')).rejects.toThrow(/repeated its next cursor/);
  });

  it('rejects limits that are not positive integers', () => {
    for (const historyLimits of [{ maxEvents: 0 }, { maxPages: -1 }, { maxEvents: 1.5 }]) {
      expect(() => Connection.create({ baseUrl: 'https://agent.example.test', historyLimits })).toThrow(TypeError);
    }
  });

  it('fails a workflow run past the limit non-retryably instead of blocking it', async () => {
    const previousManagedRuntime = process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
    process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = 'true';
    const requests: URL[] = [];
    const history = endlessHistory(0, requests, { maxPages: 3 });
    const workflow = vi.fn(async () => 'never');
    const connection = {
      health: vi.fn(async () => ({ status: 'ok' })),
      heartbeatTask: vi.fn(async () => ({ state: 'leased' })),
      appendTaskEvent: vi.fn(async () => ({ id: 'event-1' })),
      getWorkflowHistory: (workflowId: string) => history.getWorkflowHistory(workflowId),
      blockTask: vi.fn(async () => ({ state: 'blocked' })),
      completeTask: vi.fn(async () => ({ state: 'succeeded' })),
      failTask: vi.fn(async () => ({ state: 'failed' })),
    };
    let agent: Agent;
    try {
      agent = await Agent.create({
        connection: connection as unknown as Connection,
        taskQueue: 'default',
        workflows: { Endless: workflow },
        activities: {},
      });
    } finally {
      if (previousManagedRuntime == null) {
        delete process.env.POSTGRIP_AGENT_MANAGED_RUNTIME;
      } else {
        process.env.POSTGRIP_AGENT_MANAGED_RUNTIME = previousManagedRuntime;
      }
    }

    await (agent as unknown as { executeTask(task: Task): Promise<void> }).executeTask({
      id: 'workflow-task',
      namespace: 'default',
      queue: 'default',
      type: 'workflow:Endless',
      payload: { workflowType: 'Endless', workflowId: 'workflow-1', runId: 'run-1', args: [] },
      state: 'leased',
      attempt: 1,
      lease_timeout_seconds: 30,
      created_at: '2026-04-22T00:00:00Z',
      updated_at: '2026-04-22T00:00:00Z',
    } as Task);

    expect(requests).toHaveLength(3);
    expect(workflow).not.toHaveBeenCalled();
    expect(connection.blockTask).not.toHaveBeenCalled();
    expect(connection.failTask).toHaveBeenCalledWith(
      'workflow-task',
      expect.any(String),
      expect.stringContaining('limit of 3 pages'),
      expect.objectContaining({
        failure: expect.objectContaining({ type: 'WorkflowHistoryLimitExceeded', non_retryable: true }),
      }),
    );
  });
});
