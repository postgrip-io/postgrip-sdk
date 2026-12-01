import { beforeAll, describe, expect, it } from 'vitest';
import { AgentAPIError } from '../../src/agent/errors.js';
import { describeExampleError } from '../../example/errors.js';
import { fixture, requireBuiltPackage, runExample, runnableExamples } from './run-example.js';

const rejectFetch = fixture('reject-fetch.ts');
const SECRETS = ['BODY-SECRET', 'DETAILS-SECRET', 'MESSAGE-SECRET'];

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
  beforeAll(requireBuiltPackage);

  it('finds the runnable examples', () => {
    expect(runnableExamples).toEqual(expect.arrayContaining(['greeting.ts', 'longrun.ts']));
  });

  it.each(runnableExamples)('%s logs only approved fields when the API rejects a request', async (name) => {
    const { code, stdout, stderr } = await runExample(name, rejectFetch, {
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
