import { SANDBOX_RELAY_MAX_FRAME_BYTES, sandboxExecExitCode, sandboxInputBytes } from './_sandbox_relay.js';

/**
 * Most output a session holds before its first `onData` handler exists. A
 * session nobody reads cannot grow without bound: past this it is closed and
 * its exit status is unknown.
 */
export const SANDBOX_SESSION_MAX_UNREAD_OUTPUT_BYTES = 64 << 20;

export interface SandboxWebSocketConnectOptions {
  /** Connection-level headers, including the management Authorization header. */
  readonly headers: Readonly<Record<string, string>>;
}

/** Creates an authenticated WebSocket for a sandbox relay connection. */
export type SandboxWebSocketFactory = (
  url: string,
  options: SandboxWebSocketConnectOptions,
) => WebSocket;

export interface SandboxSessionOptions {
  command?: string[];
  /**
   * PTY size, defaulting to 24x80. Fixed for the session's life — the relay
   * has no resize channel, so a terminal resized mid-session cannot tell the
   * sandbox.
   */
  rows?: number;
  columns?: number;
  /**
   * Overrides where the WebSocket dials, defaulting to the connection's base
   * URL. Needed when the API is reached through a proxy that doesn't forward
   * WebSocket upgrades — the relay is deliberately not proxied.
   */
  relayBaseUrl?: string;
  /**
   * Overrides WebSocket construction. The factory receives every configured
   * connection header, including the management Authorization credential.
   */
  webSocketFactory?: SandboxWebSocketFactory;
  /**
   * Legacy constructor override. Header-capable Node implementations receive
   * the connection headers in their constructor options. Prefer
   * `webSocketFactory` for new integrations.
   */
  webSocketImpl?: typeof WebSocket;
}

/**
 * A live sandbox session: a raw bidirectional byte stream plus the process
 * exit code once it closes.
 *
 * For `pty` this is terminal traffic; for `exec` it is the process's stdout
 * and stderr **interleaved on one stream** — the relay multiplexes both, so
 * they cannot be separated client-side. Message boundaries are otherwise
 * opaque, except that `closeInput` sends the reserved zero-length binary
 * stdin-EOF message.
 *
 * Output is captured from the moment the socket is created. Output that
 * arrives before the first `onData` handler is held, up to 64 MiB, and
 * delivered to that handler when it is registered. More unread output closes
 * the session, and `exitCode` then resolves `undefined`.
 */
export class SandboxSession {
  private readonly closed: Promise<number | undefined>;
  private readonly handlers: Array<(chunk: Uint8Array) => void> = [];
  private inputClosed = false;
  private reportedExitCode: number | undefined;
  /** Output received before any handler; `undefined` once one is registered. */
  private unread: Uint8Array[] | undefined = [];
  private unreadBytes = 0;
  /** Set once unread output overflowed; the stream has a gap from then on. */
  private overflowed = false;

  constructor(private readonly socket: WebSocket) {
    // Listen before anything can await. The Node `ws` client dispatches
    // frames that arrived with the upgrade response synchronously after
    // `open`, before any promise continuation runs, so a listener attached
    // once the session has been handed to the caller misses them.
    socket.addEventListener('message', (event: MessageEvent) => {
      const chunk = messageBytes(event.data);
      if (chunk !== undefined) this.receive(chunk);
    });
    this.closed = new Promise((resolve) => {
      socket.addEventListener('close', (event) => {
        // After an unread overflow the output is incomplete, so a process exit
        // status the peer sent while the SDK was closing does not describe it.
        this.reportedExitCode = this.overflowed ? undefined : sandboxExecExitCode(event.code);
        resolve(this.reportedExitCode);
      }, { once: true });
    });
  }

  /** Sends bytes to the sandbox's stdin. */
  send(data: Uint8Array | string): void {
    if (this.inputClosed) {
      throw new Error('postgrip-agent: sandbox session input is closed');
    }
    const bytes = sandboxInputBytes(data);
    // An empty binary message is the stdin-EOF control. Preserve send's byte
    // stream semantics by making empty writes no-ops; closeInput owns it.
    if (bytes.byteLength === 0) return;
    this.socket.send(bytes);
  }

  /** Signals stdin EOF while keeping output and exit-status delivery open. */
  closeInput(): void {
    if (this.inputClosed) return;
    try {
      this.socket.send(new Uint8Array(0));
    } catch (error) {
      // A command that does not read stdin may report its valid exit before
      // this empty EOF frame is written. Preserve that process result; a
      // transport close without an exec status must still surface as error.
      if (this.reportedExitCode === undefined) throw error;
    }
    this.inputClosed = true;
  }

  /**
   * Registers a handler for sandbox output.
   *
   * The first handler receives, before this returns, the output that arrived
   * since the socket was created and has not been delivered. Every handler
   * receives the output that arrives after it is registered.
   */
  onData(handler: (chunk: Uint8Array) => void): void {
    this.handlers.push(handler);
    const unread = this.unread;
    if (unread === undefined) return;
    this.unread = undefined;
    this.unreadBytes = 0;
    for (const chunk of unread) handler(chunk);
  }

  /**
   * Resolves with the process exit code when the session ends.
   *
   * Resolves `undefined` when the close status carried no exit code — which
   * means the transport ended rather than the process, and must not be read as
   * a successful run.
   */
  async exitCode(): Promise<number | undefined> {
    return this.closed;
  }

  /** Closes the session immediately. */
  close(): void {
    this.socket.close();
  }

  private receive(chunk: Uint8Array): void {
    if (this.overflowed) return;
    const unread = this.unread;
    if (unread === undefined) {
      for (const handler of this.handlers) handler(chunk);
      return;
    }
    if (chunk.byteLength > SANDBOX_SESSION_MAX_UNREAD_OUTPUT_BYTES - this.unreadBytes) {
      // Nobody is reading. Dropping output would hand a later handler a
      // stream with a silent gap, so end the session instead: its exit
      // status resolves undefined, as for any transport close. Messages that
      // arrive while it closes would follow the gap, so they are ignored too.
      this.overflowed = true;
      unread.length = 0;
      this.unreadBytes = 0;
      this.socket.close();
      return;
    }
    unread.push(chunk);
    this.unreadBytes += chunk.byteLength;
  }
}

function messageBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return new TextEncoder().encode(data);
  return undefined;
}

/**
 * Dials the relay and resolves with the session once the socket opens. The
 * caller supplies an authorized relay URL and the connection headers.
 */
export async function openSandboxSession(
  createWebSocket: SandboxWebSocketFactory,
  url: string,
  options: SandboxWebSocketConnectOptions,
): Promise<SandboxSession> {
  const socket = createWebSocket(url, options);
  socket.binaryType = 'arraybuffer';
  // Construct the session, and so its message listener, before awaiting open.
  const session = new SandboxSession(socket);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('postgrip-agent: sandbox relay dial failed')), {
      once: true,
    });
  });
  return session;
}

type HeaderCapableWebSocketConstructor = new (
  url: string,
  protocols?: string | string[],
  options?: { headers?: Readonly<Record<string, string>> },
) => WebSocket;

export async function resolveSandboxWebSocketFactory(
  options: SandboxSessionOptions,
  headers: Readonly<Record<string, string>>,
): Promise<SandboxWebSocketFactory> {
  if (options.webSocketFactory) {
    return options.webSocketFactory;
  }
  if (options.webSocketImpl) {
    const WebSocketImpl = options.webSocketImpl as unknown as HeaderCapableWebSocketConstructor;
    return (url, connectOptions) => new WebSocketImpl(url, [], { headers: connectOptions.headers });
  }

  // The standard WebSocket API cannot attach an Authorization header. Use the
  // header-capable `ws` implementation on Node/Bun even when a global
  // WebSocket exists (Node 22+), otherwise token-authenticated relays fail.
  if (typeof process !== 'undefined' && process.versions?.node) {
    const { WebSocket: NodeWebSocket } = await import('ws');
    // The relay forwards whole frames no larger than its frame bound. Hold
    // ws to the same bound instead of its 100 MiB default, so one oversized
    // message fails the session (close 1009) before it is buffered.
    return (url, connectOptions) => new NodeWebSocket(url, {
      headers: { ...connectOptions.headers },
      maxPayload: SANDBOX_RELAY_MAX_FRAME_BYTES,
    }) as unknown as WebSocket;
  }

  const WebSocketImpl = globalThis.WebSocket;
  if (!WebSocketImpl) {
    throw new Error(
      'postgrip-agent: no WebSocket implementation available; pass webSocketFactory',
    );
  }
  if (Object.keys(headers).length > 0) {
    throw new Error(
      'postgrip-agent: browser WebSocket cannot send configured relay headers; ' +
        'authenticate with same-origin cookies or pass webSocketFactory in a header-capable runtime',
    );
  }
  return (url) => new WebSocketImpl(url);
}
