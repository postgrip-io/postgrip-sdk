import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { AgentAPIError } from '../../src/agent/errors.js';
import { describeExampleError } from '../../example/errors.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const exampleDir = join(packageRoot, 'example');
const rejectFetch = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/reject-fetch.ts');
const SECRETS = ['BODY-SECRET', 'DETAILS-SECRET', 'MESSAGE-SECRET'];

// Every runnable example: a module with a top-level `main()` failure handler.
const runnableExamples = readdirSync(exampleDir)
  .filter((name) => name.endsWith('.ts'))
  .filter((name) => /^main\(\)\.catch\(/m.test(readFileSync(join(exampleDir, name), 'utf8')));

function apiError(): AgentAPIError {
  return new AgentAPIError({
    status: 400,
    code: 'BAD_REQUEST',
    message: 'MESSAGE-SECRET',
    requestId: 'req-123',
    details: { token: 'DETAILS-SECRET' },
    method: 'POST',
    route: '/v1/tasks',
    responseBody: '{"token":"BODY-SECRET"}',
  });
}

describe('describeExampleError', () => {
  it('keeps approved API error fields and drops server content', () => {
    const text = describeExampleError(apiError());

    expect(text).toBe(
      'AgentAPIError: postgrip-agent: "POST" "/v1/tasks" -> 400 Bad Request status=400 code="BAD_REQUEST" method="POST" route="/v1/tasks" requestId="req-123"',
    );
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  it('omits the cause chain and other properties of ordinary errors', () => {
    const error = Object.assign(new Error('submit failed', { cause: apiError() }), {
      responseBody: 'BODY-SECRET',
      details: { token: 'DETAILS-SECRET' },
    });

    expect(describeExampleError(error)).toBe('Error: submit failed');
  });

  it('does not stringify thrown non-Error values', () => {
    expect(describeExampleError({ token: 'BODY-SECRET' })).toBe('non-Error value thrown (object)');
  });
});

describe('runnable examples', () => {
  beforeAll(() => {
    if (!existsSync(join(packageRoot, 'dist/agent/index.js'))) {
      throw new Error('examples import @postgrip/sdk/agent from dist; run `bun run build` first');
    }
  });

  it('finds the runnable examples', () => {
    expect(runnableExamples).toEqual(expect.arrayContaining(['greeting.ts', 'longrun.ts']));
  });

  it.each(runnableExamples)('%s logs only approved fields when the API rejects a request', async (name) => {
    const { code, stdout, stderr } = await runExample(name, {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      POSTGRIP_AGENT_URL: 'https://agent.example.test',
      POSTGRIP_AGENT_TOKEN: 'example-test-token',
      POSTGRIP_AGENT_MANAGED_RUNTIME: 'false',
    });

    expect(code).toBe(1);
    expect(stderr).toContain('AgentAPIError: postgrip-agent:');
    expect(stderr).toContain('status=400');
    expect(stderr).toContain('requestId="req-123"');
    for (const secret of SECRETS) expect(stdout + stderr).not.toContain(secret);
  }, 30_000);
});

function runExample(name: string, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('bun', ['--preload', rejectFetch, join('example', name)], { cwd: packageRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}
