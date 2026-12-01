const HISTORY_PAGE_MAXIMUM_LIMIT = 500;
const DEFAULT_HISTORY_MAX_EVENTS = 100_000;
const DEFAULT_HISTORY_MAX_PAGES = 1_000;

/**
 * Following a task-event or workflow-history cursor chain would exceed the
 * connection's `historyLimits`. No item past the bound is returned or yielded.
 */
export class HistoryLimitError extends Error {
  /** Which bound was reached: `'events'` or `'pages'`. */
  readonly limit: 'events' | 'pages';
  /** The configured bound that would have been exceeded. */
  readonly maximum: number;

  constructor(limit: 'events' | 'pages', maximum: number) {
    super(`postgrip-agent: history exceeds the limit of ${maximum} ${limit}`);
    this.name = 'HistoryLimitError';
    this.limit = limit;
    this.maximum = maximum;
  }
}

export interface HistoryPageOptions {
  cursor?: string;
  limit?: number;
  signal?: AbortSignal;
}

/**
 * Bounds one automatic walk of a task-event or workflow-history cursor chain,
 * including the workflow runtime's replay fetch. Omitted fields default to
 * 100,000 events and 1,000 pages; a single page request is not limited.
 */
export interface HistoryLimits {
  /** The largest number of items one walk accepts. */
  maxEvents?: number;
  /** The largest number of pages one walk requests. */
  maxPages?: number;
}

export function resolveHistoryLimits(limits: HistoryLimits = {}): Required<HistoryLimits> {
  return {
    maxEvents: positiveLimit('maxEvents', limits.maxEvents, DEFAULT_HISTORY_MAX_EVENTS),
    maxPages: positiveLimit('maxPages', limits.maxPages, DEFAULT_HISTORY_MAX_PAGES),
  };
}

function positiveLimit(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`postgrip-agent: historyLimits.${name} must be a positive integer`);
  }
  return value;
}

export function historyPageQuery(options: HistoryPageOptions): URLSearchParams {
  const query = new URLSearchParams();
  if (options.cursor) query.set('cursor', options.cursor);
  if (options.limit != null) query.set('limit', String(options.limit));
  return query;
}

/**
 * Follows one cursor chain within `limits`. It rejects an empty or repeated
 * next cursor, refuses to request a page past `maxPages` and refuses a page
 * whose items would take the walk past `maxEvents`.
 */
export async function* iterateHistoryPages<T>(
  fetchPage: (options: HistoryPageOptions) => Promise<{ items: T[]; nextCursor?: string }>,
  limits: Required<HistoryLimits>,
  signal?: AbortSignal,
): AsyncGenerator<T, void, void> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  let pages = 0;
  let events = 0;
  while (true) {
    signal?.throwIfAborted();
    if (pages >= limits.maxPages) throw new HistoryLimitError('pages', limits.maxPages);
    pages += 1;
    const page = await fetchPage({ cursor, limit: HISTORY_PAGE_MAXIMUM_LIMIT, signal });
    if (page.items.length > limits.maxEvents - events) throw new HistoryLimitError('events', limits.maxEvents);
    events += page.items.length;
    for (const item of page.items) {
      signal?.throwIfAborted();
      yield item;
    }
    if (page.nextCursor == null) return;
    const next = page.nextCursor.trim();
    if (next === '') throw new Error('postgrip-agent: history page returned an empty next cursor');
    if (seen.has(next)) throw new Error('postgrip-agent: history page repeated its next cursor');
    seen.add(next);
    cursor = next;
  }
}
