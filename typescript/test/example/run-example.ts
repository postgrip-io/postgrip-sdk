import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const exampleDir = join(packageRoot, 'example');

/** Every runnable example: a module with a top-level `main()` failure handler. */
export const runnableExamples = readdirSync(exampleDir)
  .filter((name) => name.endsWith('.ts'))
  .filter((name) => /^main\(\)\.catch\(/m.test(readFileSync(join(exampleDir, name), 'utf8')));

export function fixture(name: string): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures', name);
}

export function requireBuiltPackage(): void {
  if (!existsSync(join(packageRoot, 'dist/agent/index.js'))) {
    throw new Error('examples import @postgrip/sdk/agent from dist; run `bun run build` first');
  }
}

/** Runs one example in a `bun` subprocess with `preload` replacing `fetch`. */
export function runExample(
  name: string,
  preload: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('bun', ['--preload', preload, join('example', name)], {
      cwd: packageRoot,
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on('error', rejectRun);
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
  });
}
