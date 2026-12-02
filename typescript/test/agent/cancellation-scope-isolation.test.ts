import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../src/agent/agent.js';
import { CancelledFailure } from '../../src/agent/errors.js';
import type { Connection } from '../../src/agent/connection.js';
import type { CancellationScopeType, Task, WorkflowHistoryEvent } from '../../src/agent/types.js';
import { CancellationScope, cancellationRequested, proxyActivities, runInWorkflowRuntime, sleep } from '../../src/agent/workflow.js';

const { cleanup } = proxyActivities<{ cleanup(): Promise<void> }>();

// A shielded branch and a cancellable sibling run concurrently after cancellation.
async function ConcurrentScopesWorkflow(): Promise<string> {
  await Promise.all([
    CancellationScope.nonCancellable(() => cleanup()),
    (async () => {
      try {
        await sleep(86_400_000);
      } catch (err) {
        if (!(err instanceof CancelledFailure)) throw err;
      }
    })(),
  ]);
  return 'done';
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

function fakeRuntime(cancelled = false) {
  return {
    workflowId: 'workflow-1', workflowRunId: 'run-1', taskQueue: 'default', workflowType: 'Test',
    executeActivity: vi.fn(), executeChild: vi.fn(), continueAsNew: vi.fn() as never,
    sleep: vi.fn(async () => undefined), condition: vi.fn(async () => true),
    cancellationRequested: () => cancelled,
    now: () => undefined,
    setSignalHandler: vi.fn(), setQueryHandler: vi.fn(), setUpdateHandler: vi.fn(), emit: vi.fn(async () => undefined),
  };
}

describe('cancellation scope isolation across concurrent branches', () => {
  it('does not leak a shielded scope into a sibling created while it is active', async () => {
    const seen: Record<string, CancellationScopeType | boolean> = {};
    await runInWorkflowRuntime(fakeRuntime(true), async () => {
      const gate = deferred();
      await Promise.all([
        CancellationScope.nonCancellable(async () => {
          await gate.promise;
          seen.shielded = CancellationScope.current();
        }),
        (async () => {
          seen.sibling = CancellationScope.current();
          seen.siblingCancelled = cancellationRequested();
          gate.resolve();
        })(),
      ]);
      seen.after = CancellationScope.current();
    });
    expect(seen).toEqual({ shielded: 'non_cancellable', sibling: 'cancellable', siblingCancelled: true, after: 'cancellable' });
  });

  it('keeps each branch scope when overlapping scopes exit out of order', async () => {
    const seen: CancellationScopeType[] = [];
    await runInWorkflowRuntime(fakeRuntime(), async () => {
      const shieldedDone = deferred();
      // The shielded scope is entered first but exits before its sibling.
      await Promise.all([
        CancellationScope.nonCancellable(async () => {
          await Promise.resolve();
          seen.push(CancellationScope.current());
        }).then(shieldedDone.resolve),
        CancellationScope.cancellable(async () => {
          await shieldedDone.promise;
          seen.push(CancellationScope.current());
        }),
      ]);
    });
    expect(seen).toEqual(['non_cancellable', 'cancellable']);
  });

  it('inherits the enclosing scope in branches started inside it', async () => {
    const seen: CancellationScopeType[] = [];
    await runInWorkflowRuntime(fakeRuntime(), async () => {
      await CancellationScope.nonCancellable(async () => {
        await Promise.all([
          (async () => { await Promise.resolve(); seen.push(CancellationScope.current()); })(),
          CancellationScope.cancellable(async () => { seen.push(CancellationScope.current()); }),
        ]);
      });
    });
    expect(seen).toEqual(['cancellable', 'non_cancellable']);
  });

  describe('Agent dispatch', () => {
    beforeEach(() => vi.stubEnv('POSTGRIP_AGENT_MANAGED_RUNTIME', 'true'));
    afterEach(() => vi.unstubAllEnvs());

    it('cancels the cancellable sibling of a shielded cleanup branch', async () => {
      const history: WorkflowHistoryEvent[] = [{ type: 'WorkflowCancellationRequested', attributes: { reason: 'operator cancelled' } } as WorkflowHistoryEvent];
      const task = {
        id: 'workflow-task', namespace: 'default', queue: 'default', type: 'workflow:ConcurrentScopesWorkflow',
        payload: { workflowType: 'ConcurrentScopesWorkflow', workflowId: 'workflow-1', runId: 'run-1', args: [] },
        state: 'leased', lease_timeout_seconds: 30,
      } as Task;
      const c = {
        health: vi.fn(async () => ({ status: 'ok' })), configureAgentAuth: vi.fn(),
        getWorkflowHistory: vi.fn(async () => history), heartbeatTask: vi.fn(async () => ({})),
        appendTaskEvent: vi.fn(async () => ({})), failTask: vi.fn(async () => ({})),
        completeTask: vi.fn(async () => ({})), blockTask: vi.fn(async () => ({})),
        enqueueTask: vi.fn(async () => ({ id: 'cleanup-task' })),
        getTask: vi.fn(async (id: string) => ({ ...task, id, state: 'queued' })),
        getWorkflow: vi.fn(async () => ({ task_id: 'workflow-task', queue: 'default' })),
      };
      const agent = await Agent.create({ connection: c as unknown as Connection, taskQueue: 'default', workflows: { ConcurrentScopesWorkflow } });
      await (agent as unknown as { executeTask(t: Task): Promise<void> }).executeTask(task);
      // Only the shielded cleanup is scheduled; the sibling timer observes cancellation.
      expect(c.enqueueTask.mock.calls.map(([request]) => (request as { type: string }).type)).toEqual(['activity:cleanup']);
      expect(c.failTask).not.toHaveBeenCalled();
      expect(c.completeTask).not.toHaveBeenCalled();
      expect(c.blockTask).toHaveBeenCalledTimes(1);
    });
  });
});
