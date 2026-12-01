// Sanitizes error text before the Agent publishes it to a PostGrip task: a
// failed event message, a fail reason, a failure message or a block reason.
// The rules are identical in every SDK language and are checked against the
// shared vectors in test/fixtures/task-error-sanitization. See
// docs/design/task-error-sanitization-20261201.md.
import { ApplicationFailure, CancelledFailure } from './errors.js';
import type { FailureInfo } from './types.js';

/** Bounds sanitized text, truncation marker included, in Unicode code points. */
export const MAX_TASK_ERROR_CODE_POINTS = 2048;
/** Ends text that exceeded the bound. */
export const TASK_ERROR_TRUNCATION_MARKER = '... [truncated]';
const REDACTED = '[REDACTED]';

/** The redaction regular expression source, identical in every SDK language. */
export const TASK_ERROR_REDACTION_PATTERN = redactionPattern();
const PATTERN = new RegExp(TASK_ERROR_REDACTION_PATTERN, 'g');

/**
 * Returns text safe to publish as task error text. It keeps at most
 * MAX_TASK_ERROR_CODE_POINTS code points of the input (lone surrogates read as
 * U+FFFD), replaces each control character with a space, redacts recognized
 * credentials in one pass, and bounds the result including the marker.
 */
export function sanitizeTaskErrorText(text: string): string {
  const kept: string[] = [];
  let truncated = false;
  for (let i = 0; i < text.length;) {
    if (kept.length === MAX_TASK_ERROR_CODE_POINTS) {
      truncated = true;
      break;
    }
    let codePoint = text.charCodeAt(i);
    let width = 1;
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && isLowSurrogate(text.charCodeAt(i + 1))) {
      codePoint = text.codePointAt(i) as number;
      width = 2;
    } else if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      codePoint = 0xfffd;
    }
    if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f)) {
      codePoint = 0x20;
    }
    kept.push(String.fromCodePoint(codePoint));
    i += width;
  }
  let out = redact(kept.join(''));
  const codePoints = Array.from(out);
  if (truncated || codePoints.length > MAX_TASK_ERROR_CODE_POINTS) {
    const keep = MAX_TASK_ERROR_CODE_POINTS - Array.from(TASK_ERROR_TRUNCATION_MARKER).length;
    out = codePoints.slice(0, keep).join('') + TASK_ERROR_TRUNCATION_MARKER;
  }
  return out;
}

/** The sanitized fail reason and failure record published for a task error. */
export function taskFailureReport(err: unknown): { message: string; failure: FailureInfo } {
  const failure = failureInfoFromError(err);
  return {
    message: sanitizeTaskErrorText(err instanceof Error ? err.message : String(err)),
    failure: { ...failure, message: sanitizeTaskErrorText(failure.message ?? '') },
  };
}

function failureInfoFromError(err: unknown): FailureInfo {
  if (err instanceof ApplicationFailure) {
    return {
      message: err.message,
      type: err.type,
      non_retryable: err.nonRetryable,
      details: err.details,
    };
  }
  if (err instanceof CancelledFailure) {
    return {
      message: err.message,
      type: 'CancelledFailure',
      non_retryable: true,
    };
  }
  if (err instanceof Error) {
    return {
      message: err.message,
      type: err.name || 'Error',
    };
  }
  return {
    message: String(err),
    type: 'Error',
  };
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

function redact(text: string): string {
  return text.replace(PATTERN, (match: string, pem?: string, key?: string, value?: string, scheme?: string, spaces?: string) => {
    if (pem !== undefined) return REDACTED;
    if (key !== undefined && value !== undefined) return key + redactedValue(value);
    if (scheme !== undefined && spaces !== undefined) return scheme + spaces + REDACTED;
    return REDACTED;
  });
}

/** Keeps the quotes of a quoted value. */
function redactedValue(value: string): string {
  if (value.startsWith('"')) return `"${REDACTED}"`;
  if (value.startsWith("'")) return `'${REDACTED}'`;
  return REDACTED;
}

/**
 * Builds the shared alternation. Leftmost-first matching picks, at the
 * earliest position, a private key block, a key/value pair, an authorization
 * scheme with its credential, or a PostGrip credential.
 */
function redactionPattern(): string {
  const pem = '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\\s\\S]*)';
  const scheme = `(?:${caseless('bearer')}|${caseless('basic')})`;
  const credential = '[A-Za-z0-9._~+/=-]+';
  const keyword = `(?:${[
    caseless('token'), caseless('secret'), caseless('passwd'), caseless('password'),
    `${caseless('api')}[_-]?${caseless('key')}`, caseless('credential'),
    caseless('authorization'), caseless('cookie'),
  ].join('|')})`;
  const key = `${keyword}[A-Za-z0-9_-]*["']?[ ]*[:=][ ]*`;
  const value = '(?:"(?:[^"\\\\]|\\\\[\\s\\S])*"?|\'(?:[^\'\\\\]|\\\\[\\s\\S])*\'?|'
    + `${pem}|${scheme} +${credential}|`
    + '[^ "\'`,;&<>(){}\\[\\]]+)';
  return `(${pem})|(${key})(${value})|\\b(${scheme})( +)${credential}|(?:pgt|pgss|pgsvc)_[A-Za-z0-9_-]+`;
}

/** Matches an ASCII word in any letter case, without Unicode case folding. */
function caseless(word: string): string {
  return Array.from(word, (char) => {
    const lower = char.toLowerCase();
    const upper = char.toUpperCase();
    return lower === upper ? char : `[${upper}${lower}]`;
  }).join('');
}
