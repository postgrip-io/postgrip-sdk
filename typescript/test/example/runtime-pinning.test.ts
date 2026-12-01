import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  RUNTIME_COMMAND,
  RUNTIME_IMAGE,
  RUNTIME_SOURCE_REF,
  RUNTIME_SOURCE_SHA256,
  runtimeArgs,
  runtimeSourceEnv,
} from '../../example/runtime.js';
import { fixture, requireBuiltPackage, runExample, runnableExamples } from './run-example.js';

const REF = '0123456789abcdef0123456789abcdef01234567';
const SHA256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const SECRETS: Record<string, string> = {
  POSTGRIP_TOKEN: 'management-secret',
  POSTGRIP_AGENT_TOKEN: 'legacy-management-secret',
  POSTGRIP_AGENT_ACCESS_TOKEN: 'delegated-access-secret',
  POSTGRIP_AGENT_REFRESH_TOKEN: 'delegated-refresh-secret',
  POSTGRIP_AGENT_SIGNING_PRIVATE_KEY: 'delegated-signing-secret',
};

describe('pinned runtime defaults', () => {
  it('uses a digest-qualified image and a full source pin', () => {
    expect(RUNTIME_IMAGE).toMatch(/^[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/);
    expect(RUNTIME_SOURCE_REF).toMatch(/^[0-9a-f]{40}$/);
    expect(RUNTIME_SOURCE_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('verifies the source archive before unpacking it and installs nothing floating', () => {
    const [flag, script] = runtimeArgs('greeting');
    expect(flag).toBe('-lc');
    for (const expected of [
      'set -eu',
      '/archive/${SDK_EXAMPLE_RUNTIME_REF:?}.tar.gz',
      'echo "${SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256:?}  $archive" | sha256sum -c -',
      'bun install --frozen-lockfile',
      'exec bun run example/greeting.ts',
    ]) {
      expect(script).toContain(expected);
    }
    expect(script.indexOf('sha256sum -c')).toBeLessThan(script.indexOf('tar -xzf'));
    for (const floating of [':-main', 'apt-get', 'git clone', 'bun add', 'npm install', 'POSTGRIP_']) {
      expect(script).not.toContain(floating);
    }
  });

  it('accepts only a complete source override', () => {
    expect(runtimeSourceEnv({})).toEqual({
      SDK_EXAMPLE_RUNTIME_REF: RUNTIME_SOURCE_REF,
      SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256: RUNTIME_SOURCE_SHA256,
    });
    const pinned = { SDK_EXAMPLE_RUNTIME_REF: REF, SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256: SHA256 };
    expect(runtimeSourceEnv(pinned)).toEqual(pinned);
    expect(runtimeSourceEnv({ POSTGRIP_EXAMPLE_RUNTIME_REF: REF, POSTGRIP_EXAMPLE_RUNTIME_ARCHIVE_SHA256: SHA256 })).toEqual(pinned);
    for (const invalid of [
      { SDK_EXAMPLE_RUNTIME_REF: REF },
      { SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256: SHA256 },
      { SDK_EXAMPLE_RUNTIME_REF: 'main', SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256: SHA256 },
      { SDK_EXAMPLE_RUNTIME_REF: REF, SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256: 'abc' },
    ]) {
      expect(() => runtimeSourceEnv(invalid)).toThrow(/set both or neither/);
    }
  });
});

describe('submitted runtime tasks', () => {
  beforeAll(requireBuiltPackage);

  it.each(runnableExamples)('%s submits the pinned defaults and no credential', async (name) => {
    const dir = mkdtempSync(join(tmpdir(), 'postgrip-example-'));
    try {
      const captureFile = join(dir, 'requests.jsonl');
      const { code, stderr } = await runExample(name, fixture('capture-fetch.ts'), {
        ...SECRETS,
        POSTGRIP_AGENT_URL: 'https://agent.example.test',
        POSTGRIP_AGENT_MANAGED_RUNTIME: 'false',
        EXAMPLE_CAPTURE_FILE: captureFile,
      });
      expect(code, stderr).toBe(0);

      const requests = readFileSync(captureFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { method: string; path: string; body: string });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ method: 'POST', path: '/api/v1/tasks' });
      const task = JSON.parse(requests[0].body) as { type: string; payload: { image: string; command: string; args: string[]; env: Record<string, string> } };
      expect(task.type).toBe('workflow.runtime');
      expect(task.payload.image).toBe(RUNTIME_IMAGE);
      expect(task.payload.command).toBe(RUNTIME_COMMAND);
      expect(task.payload.args).toEqual(runtimeArgs(name.replace(/\.ts$/, '')));
      expect(task.payload.env).toMatchObject({
        SDK_EXAMPLE_RUNTIME_REF: RUNTIME_SOURCE_REF,
        SDK_EXAMPLE_RUNTIME_ARCHIVE_SHA256: RUNTIME_SOURCE_SHA256,
      });
      for (const key of Object.keys(task.payload.env)) expect(key).toMatch(/^SDK_EXAMPLE_/);
      for (const [key, secret] of Object.entries(SECRETS)) {
        expect(requests[0].body, key).not.toContain(secret);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
