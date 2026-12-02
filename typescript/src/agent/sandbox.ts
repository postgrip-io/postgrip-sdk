import type { Connection } from './connection.js';
import { resolvePollIntervalMs } from './_poll_interval.js';
import { resolveWaitTimeoutMs } from './_wait_timeout.js';
import { abortableDelay, deadlineSignal } from '../internal/polling.js';
import {
  SANDBOX_EXEC_CLOSE_STATUS_BASE,
  SANDBOX_EXEC_CLOSE_STATUS_MAX,
  SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES,
  SANDBOX_RELAY_MAX_FRAME_BYTES,
  sandboxExecExitCode,
  sandboxExecMaxOutputBytes,
  sandboxInputBytes,
  sandboxRelayUrl,
} from './_sandbox_relay.js';
import { SandboxOutputLimitError } from './errors.js';
import {
  openSandboxSession,
  resolveSandboxWebSocketFactory,
  SandboxSession,
  type SandboxSessionOptions,
  type SandboxWebSocketConnectOptions,
  type SandboxWebSocketFactory,
} from './_sandbox_session.js';
import type {
  CreateSandboxSessionRequest,
  CreateSandboxSessionResponse,
  Sandbox,
  SandboxCreateRequest,
  SandboxSessionKind,
  SandboxWorkspace,
} from './types.js';

export {
  SANDBOX_EXEC_CLOSE_STATUS_BASE,
  SANDBOX_EXEC_CLOSE_STATUS_MAX,
  SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES,
  SANDBOX_RELAY_MAX_FRAME_BYTES,
  sandboxExecExitCode,
  sandboxRelayUrl,
  SandboxSession,
};
export type { SandboxSessionOptions, SandboxWebSocketConnectOptions, SandboxWebSocketFactory };

export interface SandboxWaitOptions {
  /**
   * Defaults to 120_000 ms. Must be a positive number of milliseconds no
   * greater than 2_147_483_647; anything else throws a `TypeError` before
   * polling.
   */
  timeoutMs?: number;
  /**
   * Defaults to 1_000 ms. Must be a positive number of milliseconds no greater
   * than 2_147_483_647; anything else throws a `TypeError` before polling.
   */
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

export interface SandboxExecOptions extends Omit<SandboxSessionOptions, 'command'> {
  /** Bytes delivered to stdin before the SDK signals EOF. Defaults to empty. */
  stdin?: Uint8Array | string;
  /**
   * Most output bytes collected in memory, defaulting to
   * `SANDBOX_EXEC_DEFAULT_MAX_OUTPUT_BYTES` (64 MiB). More output rejects with
   * `SandboxOutputLimitError` and closes the session. Use `openSession` to
   * stream output of unbounded size.
   */
  maxOutputBytes?: number;
}

/**
 * Sandbox lifecycle and execution.
 *
 * Sandbox endpoints authenticate on the management lane: construct the
 * Connection with `authToken` set to a management token. An agent access token
 * is rejected by every endpoint here.
 */
export class SandboxClient {
  constructor(private readonly connection: Connection) {}

  async create(request: SandboxCreateRequest): Promise<Sandbox> {
    return this.connection.createSandbox(request);
  }

  async list(): Promise<Sandbox[]> {
    return this.connection.listSandboxes();
  }

  async get(sandboxId: string, signal?: AbortSignal): Promise<Sandbox> {
    return this.connection.getSandbox(requireSandboxId(sandboxId), signal);
  }

  async start(sandboxId: string): Promise<Sandbox> {
    return this.connection.startSandbox(requireSandboxId(sandboxId));
  }

  async stop(sandboxId: string): Promise<Sandbox> {
    return this.connection.stopSandbox(requireSandboxId(sandboxId));
  }

  async delete(sandboxId: string): Promise<Sandbox> {
    return this.connection.deleteSandbox(requireSandboxId(sandboxId));
  }

  /**
   * Uploads a gzipped tar archive; the record's `id` goes in
   * `SandboxCreateRequest.workspaceId`. Identical bytes return the existing
   * record with its `expiresAt` renewed to 24 hours after this upload. An
   * expired workspace that no live sandbox uses is deleted.
   */
  async uploadWorkspace(
    archive: BodyInit,
    metadata: { repositoryName?: string; revision?: string } = {},
  ): Promise<SandboxWorkspace> {
    return this.connection.uploadWorkspace(archive, metadata);
  }

  async listWorkspaces(): Promise<SandboxWorkspace[]> {
    return this.connection.listWorkspaces();
  }

  async getWorkspace(workspaceId: string): Promise<SandboxWorkspace> {
    return this.connection.getWorkspace(requireWorkspaceId(workspaceId));
  }

  /** Deletes a workspace unless a live sandbox still references it. */
  async deleteWorkspace(workspaceId: string): Promise<void> {
    await this.connection.deleteWorkspace(requireWorkspaceId(workspaceId));
  }

  async createSession(
    sandboxId: string,
    request: CreateSandboxSessionRequest = {},
  ): Promise<CreateSandboxSessionResponse> {
    return this.connection.createSandboxSession(requireSandboxId(sandboxId), request);
  }

  /**
   * Polls until the sandbox is ready, fails, or the wait expires.
   *
   * Readiness is `observedState === 'running'` **and**
   * `observedGeneration >= generation`. State alone can predate a start or
   * stop the assigned agent hasn't observed yet, so checking only the state
   * can return a sandbox that is about to stop.
   *
   * A `failed` reading at the current generation rejects with the sandbox's
   * failure message. The agent may still retry it at that generation, up to 5
   * attempts with backoff, so waiting again can succeed; `start` raises the
   * generation and gives a failed sandbox 5 new attempts. When the request
   * itself causes the failure, such as an image that cannot be pulled, delete
   * the sandbox and create a corrected one.
   *
   * `timeoutMs` bounds the requests too. When it expires, the error names the
   * state of the last record read, or `unknown` if no read completed in time,
   * and carries the interrupted request's error as its `cause` when the
   * deadline landed during a read. A caller abort rejects with the signal's
   * reason instead.
   */
  async waitUntilRunning(sandboxId: string, options: SandboxWaitOptions = {}): Promise<Sandbox> {
    const timeoutMs = resolveWaitTimeoutMs(options.timeoutMs, 120_000);
    const pollIntervalMs = resolvePollIntervalMs(options.pollIntervalMs, 1_000);
    const deadline = Date.now() + timeoutMs;
    let last: Sandbox | undefined;

    for (;;) {
      options.signal?.throwIfAborted();
      // Bound the request itself, not just the gaps between requests: a
      // stalled management call would otherwise outlive the wait. The
      // request's signal ends at the deadline or on the caller's abort,
      // whichever comes first.
      const request = deadlineSignal(options.signal, deadline);
      let record: Sandbox;
      try {
        record = await this.get(sandboxId, request.signal);
      } catch (error) {
        // Distinguish "the wait ran out mid-request" from a caller abort or a
        // real transport failure; only the former gets the state summary,
        // with the request's error as its cause.
        if (request.expired() && !options.signal?.aborted) {
          throw sandboxWaitTimeout(sandboxId, timeoutMs, last, error);
        }
        throw error;
      } finally {
        request.clear();
      }
      last = record;
      // Both readiness and failure are read at the current generation. A
      // `failed` left over from the previous generation does not describe the
      // state just requested, so treating it as terminal made a start issued
      // against a failed sandbox reject during the reconciliation window —
      // exactly when a caller is trying to recover.
      const observed = (record.observedGeneration ?? 0) >= (record.generation ?? 0);
      if (record.observedState === 'running' && observed) {
        return record;
      }
      if (record.observedState === 'failed' && observed) {
        throw new Error(
          `postgrip-agent: sandbox ${sandboxId} failed: ` +
            (record.failureMessage || record.failureCode || 'no failure detail reported'),
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw sandboxWaitTimeout(sandboxId, timeoutMs, last);
      }
      // Never sleep past the deadline: a poll interval longer than the time
      // remaining would otherwise return long after the timeout.
      await abortableDelay(Math.min(pollIntervalMs, remaining), options.signal);
      if (Date.now() >= deadline) {
        throw sandboxWaitTimeout(sandboxId, timeoutMs, last);
      }
    }
  }

  /**
   * Creates a session and dials the relay.
   *
   * The sandbox must already be running; while it comes up the server rejects
   * session creation with a retryable 400, so call `waitUntilRunning` first.
   * The ticket is single-use and short-lived, which is why creating and
   * dialling are one call.
   */
  async openSession(
    sandboxId: string,
    kind: Exclude<SandboxSessionKind, 'port'>,
    options: SandboxSessionOptions = {},
  ): Promise<SandboxSession> {
    if (kind !== 'pty' && kind !== 'exec') {
      throw new Error("postgrip-agent: sandbox session kind must be 'pty' or 'exec'");
    }
    if (kind === 'exec' && (!options.command || options.command.length === 0)) {
      throw new Error('postgrip-agent: sandbox exec requires a command');
    }
    const relayHeaders: Record<string, string> = {};
    this.connection.managementHeaders().forEach((value, name) => {
      relayHeaders[name] = value;
    });
    Object.freeze(relayHeaders);
    // Resolve the transport before creating the single-use server session. A
    // missing implementation must not burn a ticket or start an exec command.
    const createWebSocket = await resolveSandboxWebSocketFactory(options, relayHeaders);
    const relayBaseUrl = options.relayBaseUrl ?? this.connection.baseUrl;
    sandboxRelayUrl(
      relayBaseUrl,
      'validation',
      'validation',
      this.connection.insecureDevelopment,
    );
    const session = await this.createSession(sandboxId, {
      kind,
      command: options.command,
      rows: options.rows,
      columns: options.columns,
    });
    const url = sandboxRelayUrl(
      relayBaseUrl,
      session.id!,
      session.ticket!,
      this.connection.insecureDevelopment,
    );
    // The ticket selects and authorizes the session; the management credential
    // separately authenticates the request. Both are required by the contract.
    return openSandboxSession(createWebSocket, url, { headers: relayHeaders });
  }

  /**
   * Runs a command in the sandbox and resolves with its exit code and output.
   *
   * `output` carries stdout and stderr interleaved — the relay is one stream.
   * At most `maxOutputBytes` are collected: more output closes the session and
   * rejects with `SandboxOutputLimitError`, discarding the partial output and
   * the exit status.
   */
  async exec(
    sandboxId: string,
    command: string[],
    options: SandboxExecOptions = {},
  ): Promise<{ exitCode: number | undefined; output: Uint8Array }> {
    const { stdin, maxOutputBytes, ...sessionOptions } = options;
    // Validate deterministic local failures before createSession starts a
    // remote command and consumes its single-use relay ticket.
    const stdinBytes = stdin === undefined ? undefined : sandboxInputBytes(stdin);
    const outputLimit = sandboxExecMaxOutputBytes(maxOutputBytes);
    const session = await this.openSession(sandboxId, 'exec', { ...sessionOptions, command });
    let chunks: Uint8Array[] = [];
    let total = 0;
    let stopped = false;
    let rejectLimit: (error: SandboxOutputLimitError) => void = () => {};
    const limitReached = new Promise<never>((_, reject) => {
      rejectLimit = reject;
    });
    // Observed by the race below; this only keeps a limit reached after an
    // earlier failure from surfacing as an unhandled rejection.
    limitReached.catch(() => undefined);
    session.onData((chunk) => {
      if (stopped) return;
      if (chunk.byteLength > outputLimit - total) {
        // Stop collecting, release what was held and abandon the session: a
        // command producing unbounded output would otherwise grow this buffer
        // until the process ran out of memory.
        stopped = true;
        chunks = [];
        total = 0;
        closeQuietly(session);
        rejectLimit(new SandboxOutputLimitError(outputLimit));
        return;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    });
    try {
      if (stdinBytes !== undefined) session.send(stdinBytes);
      session.closeInput();
    } catch (error) {
      // A socket can fail after the remote exec has started. The caller has no
      // session handle from this convenience method, so tear it down here.
      stopped = true;
      chunks = [];
      closeQuietly(session);
      throw error;
    }
    const exitCode = await Promise.race([session.exitCode(), limitReached]);
    const output = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      output.set(c, offset);
      offset += c.byteLength;
    }
    return { exitCode, output };
  }
}

function closeQuietly(session: SandboxSession): void {
  try {
    session.close();
  } catch {
    // Preserve the original failure; close is best-effort cleanup.
  }
}

function requireSandboxId(sandboxId: string): string {
  if (!sandboxId) {
    // Otherwise this builds /api/v1/sandboxes/ and hits the collection route.
    throw new Error('postgrip-agent: sandbox id is required');
  }
  return sandboxId;
}

function requireWorkspaceId(workspaceId: string): string {
  if (!workspaceId) {
    throw new Error('postgrip-agent: workspace id is required');
  }
  return workspaceId;
}

/**
 * The wait's timeout error. It names the state of the last record read, so a
 * caller can tell a sandbox still scheduling from one never picked up, or
 * `unknown` when no read completed in time; `cause` is the request's error
 * when the deadline landed during a read.
 */
function sandboxWaitTimeout(sandboxId: string, timeoutMs: number, last: Sandbox | undefined, cause?: unknown): Error {
  let state = last?.observedState ?? 'unknown';
  if (last && (last.observedGeneration ?? 0) < (last.generation ?? 0)) {
    state += ' (agent has not observed the latest request)';
  }
  return new Error(
    `postgrip-agent: sandbox ${sandboxId} was not running within ${timeoutMs}ms (last observed state: ${state})`,
    cause === undefined ? undefined : { cause },
  );
}
