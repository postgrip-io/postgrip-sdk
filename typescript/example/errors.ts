// Failure reporting shared by the runnable examples.
//
// Logging an error object directly (console.error(err), util.inspect) prints
// every enumerable own property. AgentAPIError carries the raw `responseBody`
// and envelope `details`, which are untrusted server content that can contain
// secrets, so examples log only the approved fields below.

const APPROVED_API_FIELDS = ['status', 'code', 'method', 'route', 'requestId'] as const;

/**
 * Describes a failure with only approved fields: the error name and message,
 * plus status, code, method, route and requestId when the error has them.
 * The response body, details, cause chain and other properties are omitted.
 */
export function describeExampleError(error: unknown): string {
  if (!(error instanceof Error)) return `non-Error value thrown (${typeof error})`;
  const fields = error as unknown as Record<string, unknown>;
  const parts = [`${error.name}: ${error.message}`];
  for (const name of APPROVED_API_FIELDS) {
    const value = fields[name];
    if ((typeof value === 'string' && value !== '') || typeof value === 'number') {
      parts.push(`${name}=${JSON.stringify(value)}`);
    }
  }
  return parts.join(' ');
}

/** Reports an example's top-level failure with approved fields and exits non-zero. */
export function exitWithExampleError(error: unknown): never {
  console.error(describeExampleError(error));
  process.exit(1);
}
