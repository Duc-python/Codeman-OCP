/**
 * @fileoverview Pure detection of the failures that mean "this OpenCode proxy
 * is done" rather than "the model made a mistake".
 *
 * OpenCode's free tier prints its quota wall as a transcript/toast line:
 * `Free usage limit reached. Connect a provider or subscribe to OpenCode Go…`.
 * A proxy that is down or rejected prints a transport error, and a bad
 * credential prints an auth error. All three are handled by the same rotation
 * path, but with different OCP verdicts (`limited` vs `dead`).
 *
 * The detector is deliberately conservative because it scans terminal output
 * that also contains the user's code and the model's prose:
 * - the specific quota phrases match anywhere;
 * - generic markers (`429`, `rate limit`, `401`, `407`, `ECONNREFUSED`) only
 *   match on a line that also looks like an error/transport line.
 *
 * Pure: the caller passes the cleaned text and the result carries no timers.
 *
 * @module opencode-quota-patterns
 */

import { ANSI_ESCAPE_PATTERN_SIMPLE } from './utils/index.js';

export type OpenCodeFailureKind = 'quota' | 'rate_limit' | 'proxy_dead' | 'auth';

export interface OpenCodeFailureDetection {
  kind: OpenCodeFailureKind;
  /** The line that matched, trimmed for logs/UI. */
  matched: string;
}

/** Phrases specific enough to match anywhere on the line. */
const STRONG_QUOTA = [
  /free usage limit reached/i,
  /freeusagelimiterror/i,
  /connect a provider or subscribe/i,
  /insufficient_quota/i,
  /quota exceeded/i,
  /exceeded your current quota/i,
  /billing hard limit/i,
];

/** Generic quota/rate markers that need an error-ish line to count. */
const RATE_LIMIT = /(?:\b429\b|too many requests|rate.?limit (?:exceeded|reached)|rate.?limited)/i;

/** Transport failures: the proxy is unreachable, not out of quota. */
const PROXY_DEAD = /(?:ECONNREFUSED|ETIMEDOUT|ERR_PROXY_TUNNEL|Unable to connect|connection refused|\b407\b)/i;

/**
 * `ocp tui` refusing to start the pane: its own, specific error strings. These
 * are matched without the generic error-context gate because they are the
 * wrapper talking, not model prose.
 */
const OCP_START_FAILURE = /(?:proxy unreachable|proxy not found|is cooling until|no reachable proxy|no proxy ready)/i;

/** Auth failures: the proxy's upstream credential is bad. */
const AUTH = /(?:Invalid credential|authentication_error|authentication failed|\b401 Unauthorized\b)/i;

/**
 * A line that reads like an error/transport report rather than prose. The `!`
 * is OpenCode's own error glyph in the transcript; `Error:`/`Failed:` catch the
 * toast and the plain-text forms. Deliberately NOT a bare `error` anywhere: a
 * user prompt such as "fix the rate limit error" is echoed into the same
 * buffer and must not rotate a healthy session.
 */
const ERROR_CONTEXT =
  /(?:^|\s)[!✖×■]|^\s*(?:error|failed|failure)\b|\berror:|\bECONNREFUSED\b|\bETIMEDOUT\b|\bauthentication_error\b|\bInvalid credential\b|\b429 Too Many Requests\b/i;

function classifyLine(line: string): OpenCodeFailureKind | null {
  if (STRONG_QUOTA.some((pattern) => pattern.test(line))) return 'quota';
  if (OCP_START_FAILURE.test(line)) return 'proxy_dead';
  if (!ERROR_CONTEXT.test(line)) return null;
  if (RATE_LIMIT.test(line)) return 'rate_limit';
  if (PROXY_DEAD.test(line)) return 'proxy_dead';
  if (AUTH.test(line)) return 'auth';
  return null;
}

/**
 * Scan the last chunk of cleaned terminal output for the LAST actionable
 * failure. Later lines win because they are the most recent state of the pane.
 */
export function detectOpenCodeFailure(text: string): OpenCodeFailureDetection | null {
  if (!text) return null;
  const clean = text.replace(ANSI_ESCAPE_PATTERN_SIMPLE, '');
  if (!/(?:limit|quota|429|rate|401|407|ECONN|ETIMEDOUT|proxy|credential|subscribe)/i.test(clean)) {
    return null;
  }

  let result: OpenCodeFailureDetection | null = null;
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const kind = classifyLine(line);
    if (kind) result = { kind, matched: line.slice(0, 200) };
  }
  return result;
}

/** OCP's verdict for a failure: quota/rate-limit is a quota cooldown, the rest are dead. */
export function ocpStatusForFailure(kind: OpenCodeFailureKind): 'limited' | 'dead' {
  return kind === 'quota' || kind === 'rate_limit' ? 'limited' : 'dead';
}
