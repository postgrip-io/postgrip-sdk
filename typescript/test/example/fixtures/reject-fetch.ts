// Bun preload for the example error-logging test: every request is rejected
// with an error envelope whose body, details and message hold marker secrets.
globalThis.fetch = (async () => new Response(JSON.stringify({
  code: 'BAD_REQUEST',
  message: 'MESSAGE-SECRET',
  requestId: 'req-123',
  details: { token: 'DETAILS-SECRET' },
  token: 'BODY-SECRET',
}), { status: 400, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
