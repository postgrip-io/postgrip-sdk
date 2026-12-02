import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '../../src/agent/client.js';
import { Connection } from '../../src/agent/connection.js';

/**
 * Sandbox wait deadlines on a fake clock, the TypeScript counterpart of Go's
 * synctest cases in sandbox_client_test.go. Vitest's fake timers drive
 * `Date.now`, `setTimeout` and the transport's own request timer, so a
 * response the fake transport answers lands at the instant it was requested
 * and the deadline lands exactly when the test advances the clock to it.
 */

const TIMEOUT_MS = 50;
const PROVISIONING = { id: 'sbx_1', observedState: 'provisioning', generation: 1, observedGeneration: 1 };

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

/** A response that never arrives; only the request's signal ends it. */
function stalled(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init.signal;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

/** Answers GET n with `reply(n)`, counting only the sandbox reads. */
async function waitClient(reply: (read: number, init: RequestInit) => Response | Promise<Response>) {
  let reads = 0;
  const connection = await Connection.connect({
    baseUrl: 'https://agents.example.com',
    authToken: 'mgmt-token',
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (String(input).includes('/healthz')) return jsonResponse({ status: 'ok' });
      reads += 1;
      return reply(reads, init);
    }) as typeof fetch,
  });
  return { client: new Client({ connection }), reads: () => reads };
}

/** Starts the wait, advances the fake clock to the deadline and returns the outcome. */
async function expireWait(client: Client, options: { timeoutMs: number; pollIntervalMs: number; signal?: AbortSignal }) {
  const started = Date.now();
  const outcome = client.sandbox.waitUntilRunning('sbx_1', options).then(
    (record) => ({ record, error: undefined as Error | undefined }),
    (error: Error) => ({ record: undefined, error }),
  );
  await vi.advanceTimersByTimeAsync(options.timeoutMs);
  const result = await outcome;
  return { ...result, elapsed: Date.now() - started };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('SandboxClient.waitUntilRunning deadline', () => {
  it('names the last observed state when the deadline lands between polls', async () => {
    const { client, reads } = await waitClient(() => jsonResponse(PROVISIONING));
    const { error, elapsed } = await expireWait(client, { timeoutMs: TIMEOUT_MS, pollIntervalMs: 1 });
    expect(error?.message).toBe(
      `postgrip-agent: sandbox sbx_1 was not running within ${TIMEOUT_MS}ms (last observed state: provisioning)`,
    );
    expect(error?.cause).toBeUndefined();
    expect(reads()).toBeGreaterThan(1);
    expect(elapsed).toBe(TIMEOUT_MS);
  });

  it('names the last observed state and keeps the cause when the deadline lands during a later poll', async () => {
    const { client, reads } = await waitClient((read, init) => (read === 1 ? jsonResponse(PROVISIONING) : stalled(init)));
    const { error, elapsed } = await expireWait(client, { timeoutMs: TIMEOUT_MS, pollIntervalMs: 1 });
    expect(error?.message).toBe(
      `postgrip-agent: sandbox sbx_1 was not running within ${TIMEOUT_MS}ms (last observed state: provisioning)`,
    );
    expect((error?.cause as Error | undefined)?.name).toBe('TimeoutError');
    expect(reads()).toBe(2);
    expect(elapsed).toBe(TIMEOUT_MS);
  });

  it('reports an unknown state and keeps the cause when the deadline lands before the first observation', async () => {
    const { client, reads } = await waitClient((_read, init) => stalled(init));
    const { error, elapsed } = await expireWait(client, { timeoutMs: TIMEOUT_MS, pollIntervalMs: 1 });
    expect(error?.message).toBe(
      `postgrip-agent: sandbox sbx_1 was not running within ${TIMEOUT_MS}ms (last observed state: unknown)`,
    );
    expect((error?.cause as Error | undefined)?.name).toBe('TimeoutError');
    expect(reads()).toBe(1);
    expect(elapsed).toBe(TIMEOUT_MS);
  });

  it('notes a state the agent has not observed yet', async () => {
    const { client } = await waitClient(() =>
      jsonResponse({ id: 'sbx_1', observedState: 'running', generation: 2, observedGeneration: 1 }),
    );
    const { error } = await expireWait(client, { timeoutMs: TIMEOUT_MS, pollIntervalMs: 1 });
    expect(error?.message).toBe(
      `postgrip-agent: sandbox sbx_1 was not running within ${TIMEOUT_MS}ms ` +
        '(last observed state: running (agent has not observed the latest request))',
    );
  });

  it('returns at the deadline when the poll interval is longer than the timeout', async () => {
    const { client, reads } = await waitClient(() => jsonResponse(PROVISIONING));
    const { error, elapsed } = await expireWait(client, { timeoutMs: TIMEOUT_MS, pollIntervalMs: 60_000 });
    expect(error?.message).toMatch(/last observed state: provisioning\)$/);
    expect(reads()).toBe(1);
    expect(elapsed).toBe(TIMEOUT_MS);
  });

  it('surfaces the caller abort, not the deadline error, when the caller aborts mid-request', async () => {
    const controller = new AbortController();
    const reason = new Error('caller stopped waiting');
    const { client } = await waitClient((read, init) => {
      if (read === 1) return jsonResponse(PROVISIONING);
      setTimeout(() => controller.abort(reason), 10);
      return stalled(init);
    });
    const { error, elapsed } = await expireWait(client, {
      timeoutMs: TIMEOUT_MS,
      pollIntervalMs: 1,
      signal: controller.signal,
    });
    expect(error).toBe(reason);
    expect(elapsed).toBe(TIMEOUT_MS);
  });

  it('surfaces a transport failure before the deadline as is', async () => {
    const failure = new TypeError('fetch failed');
    const { client } = await waitClient(() => Promise.reject(failure));
    const { error } = await expireWait(client, { timeoutMs: TIMEOUT_MS, pollIntervalMs: 1 });
    expect(error).toBe(failure);
  });
});
