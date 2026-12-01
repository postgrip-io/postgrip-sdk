import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_TASK_ERROR_CODE_POINTS,
  sanitizeTaskErrorText,
  TASK_ERROR_REDACTION_PATTERN,
  TASK_ERROR_TRUNCATION_MARKER,
} from '../../src/agent/_task_error.js';
import { Agent } from '../../src/agent/agent.js';
import type { Connection } from '../../src/agent/connection.js';
import { ApplicationFailure, CancelledFailure } from '../../src/agent/errors.js';
import type { Task } from '../../src/agent/types.js';
import { defineQuery, defineUpdate, proxyActivities, setHandler, sleep } from '../../src/agent/workflow.js';

interface Vector {
  name: string;
  input: string;
  repeat?: number;
  expected?: string;
  expected_prefix?: string;
  expected_suffix?: string;
  expected_code_points?: number;
  must_not_contain?: string[];
}

const VECTORS = JSON.parse(readFileSync(new URL('../../../test/fixtures/task-error-sanitization/vectors.json', import.meta.url), 'utf8')) as {
  redaction_pattern: string;
  max_code_points: number;
  truncation_marker: string;
  vectors: Vector[];
};

describe('shared task error sanitization vectors', () => {
  it('use the same redaction pattern, bound and marker', () => {
    expect(TASK_ERROR_REDACTION_PATTERN).toBe(VECTORS.redaction_pattern);
    expect(VECTORS.max_code_points).toBe(MAX_TASK_ERROR_CODE_POINTS);
    expect(VECTORS.truncation_marker).toBe(TASK_ERROR_TRUNCATION_MARKER);
    expect(VECTORS.vectors.length).toBeGreaterThan(0);
  });
  for (const vector of VECTORS.vectors) {
    it(vector.name, () => {
      const got = sanitizeTaskErrorText(vector.input.repeat(vector.repeat ?? 1));
      if (vector.expected !== undefined) expect(got).toBe(vector.expected);
      expect(got.startsWith(vector.expected_prefix ?? '')).toBe(true);
      expect(got.endsWith(vector.expected_suffix ?? '')).toBe(true);
      if (vector.expected_code_points !== undefined) expect(Array.from(got)).toHaveLength(vector.expected_code_points);
      for (const forbidden of vector.must_not_contain ?? []) expect(got).not.toContain(forbidden);
      expect(Array.from(sanitizeTaskErrorText(got)).length).toBeLessThanOrEqual(MAX_TASK_ERROR_CODE_POINTS);
    });
  }

  it('bounds the work on a huge input', () => {
    const started = performance.now();
    const got = sanitizeTaskErrorText('token-----BEGIN PRIVATE KEY-----'.repeat(1 << 16));
    expect(Array.from(got).length).toBeLessThanOrEqual(MAX_TASK_ERROR_CODE_POINTS);
    expect(got.endsWith(TASK_ERROR_TRUNCATION_MARKER)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

// A handler that wraps an HTTP failure might embed a bearer credential and the
// server response body in its error text.
const LEAKY = 'upstream failed: Authorization: Bearer sk-live-123\nresponseBody={"access_token":"tok-456"}';
const SANITIZED = 'upstream failed: Authorization: [REDACTED] responseBody={"access_token":"[REDACTED]"}';

const query = defineQuery('q');
const update = defineUpdate('u');
let failWith: () => unknown = () => new Error(LEAKY);

async function Leaky(fail = false): Promise<void> {
  if (fail) throw failWith();
  setHandler(query, () => {
    throw failWith();
  });
  setHandler(update, () => {
    throw failWith();
  });
  await sleep(3_600_000);
}

async function LongActivity(): Promise<void> {
  await proxyActivities<Record<string, () => Promise<void>>>()[`step${'x'.repeat(5000)}`]!();
}

function task(id: string, type: string, payload: Record<string, unknown>): Task {
  return { id, namespace: 'default', queue: 'default', type, payload, state: 'leased', lease_timeout_seconds: 30 } as Task;
}

function connection() {
  const source = task('workflow-task-1', 'workflow:Leaky', { workflowType: 'Leaky', workflowId: 'workflow-1', runId: 'run-1', args: [] });
  return {
    health: vi.fn(async () => ({ status: 'ok' })), configureAgentAuth: vi.fn(),
    getWorkflowHistory: vi.fn(async () => []), heartbeatTask: vi.fn(async () => ({})),
    appendTaskEvent: vi.fn(async () => ({})), failTask: vi.fn(async () => ({})),
    completeTask: vi.fn(async () => ({})), blockTask: vi.fn(async () => ({})),
    enqueueTask: vi.fn(async () => ({ id: 'activity-task-9' })),
    getTask: vi.fn(async () => source),
    getWorkflow: vi.fn(async () => ({ task_id: 'workflow-task-1', queue: 'default', run_id: 'run-1' })),
  };
}

async function execute(c: ReturnType<typeof connection>, t: Task): Promise<void> {
  const agent = await Agent.create({
    connection: c as unknown as Connection,
    taskQueue: 'default',
    workflows: { Leaky, LongActivity },
    activities: { leaky: async () => { throw failWith(); } },
  });
  await (agent as unknown as { executeTask(t: Task): Promise<void> }).executeTask(t);
}

const interaction = { workflowId: 'workflow-1', workflowRunId: 'run-1', workflowType: 'Leaky', args: [] };
const PATHS: Array<[string, Task, string]> = [
  ['activity', task('activity-task', 'activity:leaky', { activityType: 'leaky', args: [] }), 'activity'],
  ['workflow', task('workflow-task', 'workflow:Leaky', { workflowType: 'Leaky', workflowId: 'workflow-2', args: [true] }), 'workflow'],
  ['query', task('query-task', 'query:Leaky', { ...interaction, queryName: 'q' }), 'query'],
  ['update', task('update-task', 'update:Leaky', { ...interaction, updateName: 'u' }), 'update'],
];

describe('task error publication', () => {
  beforeEach(() => vi.stubEnv('POSTGRIP_AGENT_MANAGED_RUNTIME', 'true'));
  afterEach(() => {
    vi.unstubAllEnvs();
    failWith = () => new Error(LEAKY);
  });

  for (const [name, makeError, wantType] of [
    ['a plain error', () => new Error(LEAKY), 'Error'],
    ['an application failure', () => ApplicationFailure.nonRetryable(LEAKY, 'Upstream'), 'Upstream'],
  ] as const) {
    for (const [path, t, stage] of PATHS) {
      it(`publishes sanitized text for ${name} on the ${path} path`, async () => {
        failWith = makeError;
        const c = connection();
        await execute(c, t);
        expect(c.appendTaskEvent).toHaveBeenCalledWith(t.id, expect.any(String), expect.objectContaining({ kind: 'failed', stage, message: SANITIZED }));
        expect(c.failTask).toHaveBeenCalledWith(t.id, expect.any(String), SANITIZED, expect.objectContaining({
          failure: expect.objectContaining({ message: SANITIZED, type: wantType }),
        }));
        expect(JSON.stringify([c.appendTaskEvent.mock.calls, c.failTask.mock.calls])).not.toMatch(/sk-live-123|tok-456/);
      });
    }
  }

  it('publishes a sanitized cancellation message and result message', async () => {
    failWith = () => new CancelledFailure(LEAKY);
    const c = connection();
    await execute(c, PATHS[1]![1]);
    expect(c.failTask).toHaveBeenCalledWith('workflow-task', expect.any(String), SANITIZED, expect.objectContaining({
      message: SANITIZED,
      failure: expect.objectContaining({ message: SANITIZED, type: 'CancelledFailure' }),
    }));
  });

  it('bounds an oversized message on every published field', async () => {
    failWith = () => new Error('x'.repeat(1 << 20));
    const c = connection();
    await execute(c, PATHS[0]![1]);
    const [, , reason, result] = c.failTask.mock.calls[0] as unknown as [string, string, string, { failure: { message: string } }];
    const event = (c.appendTaskEvent.mock.calls as unknown as Array<[string, string, { kind: string; message: string }]>)
      .find(([, , e]) => e.kind === 'failed')![2];
    for (const text of [reason, result.failure.message, event.message]) {
      expect(Array.from(text)).toHaveLength(MAX_TASK_ERROR_CODE_POINTS);
      expect(text.endsWith(TASK_ERROR_TRUNCATION_MARKER)).toBe(true);
    }
  });

  it('bounds a block reason', async () => {
    const c = connection();
    await execute(c, task('workflow-task', 'workflow:LongActivity', { workflowType: 'LongActivity', workflowId: 'workflow-3', args: [] }));
    const reason = (c.blockTask.mock.calls[0] as unknown as [string, string, string])[2];
    expect(reason.startsWith('scheduled activity stepxxx')).toBe(true);
    expect(Array.from(reason)).toHaveLength(MAX_TASK_ERROR_CODE_POINTS);
    expect(reason.endsWith(TASK_ERROR_TRUNCATION_MARKER)).toBe(true);
  });
});
