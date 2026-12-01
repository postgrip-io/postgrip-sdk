// Bun preload for the example runtime-pinning test: answers the health check,
// records every other request body to $EXAMPLE_CAPTURE_FILE and accepts it as
// task `task-1`.
import { appendFileSync } from 'node:fs';

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (/\/healthz?$/.test(url.pathname)) {
    return Response.json({ status: 'ok' });
  }
  const body = init?.body === undefined || init.body === null ? '' : String(init.body);
  appendFileSync(process.env.EXAMPLE_CAPTURE_FILE ?? '', `${JSON.stringify({ method: init?.method, path: url.pathname, body })}\n`);
  return Response.json({ id: 'task-1', type: 'workflow.runtime', status: 'queued' }, { status: 201 });
}) as unknown as typeof fetch;
