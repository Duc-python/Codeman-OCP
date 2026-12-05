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
  /** A short, human-readable snippet around the match, for logs/UI/report notes. */
  matched: string;
  /**
   * Stable dedupe key for this failure. Terminal repaints glue a whole screen
   * into one line and vary the text around the match, so `matched` itself is
   * not a safe key; the matched phrase plus the kind is.
   */
  key: string;
}

/** Phrases specific enough to match anywhere on the line. */
const STRONG_QUOTA = [
  /free usage limit reached/i,
  /freeusagelimiterror/i,
  /connect a provider or subscribe/i,
  // OpenCode 2.4.5 rewrote the wall: "You've used today's free messages. They
  // reset at 7:00 AM · 12/6/2026." (the old `Free usage limit reached…` text is
  // gone from the TUI). Both belong here; the reset time is machine-local.
  /used (?:today'?s|your) free messages/i,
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

interface ClassifiedLine {
  kind: OpenCodeFailureKind;
  /** The exact phrase that triggered the classification. */
  hit: string;
}

function classifyLine(line: string): ClassifiedLine | null {
  for (const pattern of STRONG_QUOTA) {
    const match = pattern.exec(line);
    if (match) return { kind: 'quota', hit: match[0] };
  }
  const ocp = OCP_START_FAILURE.exec(line);
  if (ocp) return { kind: 'proxy_dead', hit: ocp[0] };
  if (!ERROR_CONTEXT.test(line)) return null;
  for (const [kind, pattern] of [
    ['rate_limit', RATE_LIMIT],
    ['proxy_dead', PROXY_DEAD],
    ['auth', AUTH],
  ] as const) {
    const match = pattern.exec(line);
    if (match) return { kind, hit: match[0] };
  }
  return null;
}

/**
 * A repaint can be thousands of columns wide (the whole screen concatenated),
 * so keep a window around the match instead of the first 200 characters, which
 * may not even contain the wall that matched.
 */
function matchedSnippet(line: string, hit: string): string {
  const at = line.indexOf(hit);
  if (at < 0) return line.slice(0, 200);
  const start = Math.max(0, at - 60);
  const end = Math.min(line.length, at + hit.length + 100);
  return `${start > 0 ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
}

/**
 * Scan the last chunk of cleaned terminal output for the LAST actionable
 * failure. Later lines win because they are the most recent state of the pane.
 */
export function detectOpenCodeFailure(text: string): OpenCodeFailureDetection | null {
  if (!text) return null;
  const clean = text
    .replace(ANSI_ESCAPE_PATTERN_SIMPLE, '')
    // Ink also writes sequences the simple CSI pattern leaves behind: charset
    // designations (`ESC ( B`), a cursor style with an intermediate space
    // (`ESC [ 1 q`), OSC titles, and bare two-character escapes. They glue a
    // repaint together and leak control bytes into the UI/report note.
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ');
  if (!/(?:limit|quota|429|rate|401|407|ECONN|ETIMEDOUT|proxy|credential|subscribe|free messages)/i.test(clean)) {
    return null;
  }

  let result: OpenCodeFailureDetection | null = null;
  for (const rawLine of clean.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const classified = classifyLine(line);
    if (classified) {
      result = {
        kind: classified.kind,
        matched: matchedSnippet(line, classified.hit),
        key: `${classified.kind}:${classified.hit.toLowerCase()}`,
      };
    }
  }
  return result;
}

/** OCP's verdict for a failure: quota/rate-limit is a quota cooldown, the rest are dead. */
export function ocpStatusForFailure(kind: OpenCodeFailureKind): 'limited' | 'dead' {
  return kind === 'quota' || kind === 'rate_limit' ? 'limited' : 'dead';
}
