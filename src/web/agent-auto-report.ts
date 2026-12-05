/**
 * @fileoverview Auto-report a finished child turn to the parent's inbox.
 *
 * The lead/worker loop still had one manual step: after a worker finished its turn,
 * someone had to remember to `codeman agent post` the result before the lead could be
 * woken. With `agentAutoReport` (default ON for a session that has a parent, OFF for
 * every other session) the idle transition posts it instead:
 *
 * ```text
 * [auto-report] <session name> finished a turn
 *
 * <last response, capped at 4 KiB>
 * ```
 *
 * The inbox post then evaluates the existing inbox wake for the parent, so an idle
 * parent starts its next turn and a busy parent is covered by its own idle listener.
 *
 * Rules, all decided by the pure {@link shouldAutoReport}:
 * - a session with no parent is a hard no-op (no setting read, no transcript read,
 *   no store write), which is what keeps the user's own sessions byte-identical;
 * - the session must have completed a real turn (`Session.hasCompletedTurn`, set only
 *   by `_concludeIdle(turnEnded: true)`): a pane that only became ready at launch is
 *   not a result, even when the response reader returns startup TUI chrome;
 * - an explicit `agentAutoReport: false` disables it, even for a child;
 * - a keep-alive/keep-warm turn is not a result and is never reported;
 * - an empty response is never reported;
 * - the same response is never reported twice (SHA-256), across idle transitions and
 *   across a failed post: a failed post is logged once and not retried for that text.
 * - the idle listener runs this before the keep-warm and inbox-wake triggers, so the
 *   finished turn's response is read before either can start the next turn; an idle
 *   event that arrives during an evaluation is evaluated once more after it, not
 *   dropped (it may be a new turn that ended while the first read was awaiting).
 *
 * The decision is pure and the orchestration is this small service, so both are
 * unit-testable without a PTY.
 *
 * @consumedby web/server (idle transition), web/session-listener-wiring
 * @module web/agent-auto-report
 */

import { createHash } from 'node:crypto';
import { getErrorMessage } from '../types.js';

/** Bytes of the last response that go into the report (the header is extra). */
export const AUTO_REPORT_MAX_RESPONSE_BYTES = 4 * 1024;

/** The first line of every auto-report, before the session name. */
export const AUTO_REPORT_PREFIX = '[auto-report] ';

/** Facts the pure decision needs, with no store, clock or PTY attached. */
export interface AutoReportFacts {
  /**
   * The raw synced `agentAutoReport` setting: `undefined` keeps the default (ON for a
   * session with a parent), `false` turns it off, `true` is the same as the default.
   */
  setting: boolean | undefined;
  /** The session that just went idle. */
  sessionId: string;
  /** The session it reports to (`Session.parentSessionId`). */
  parentSessionId?: string | null;
  /**
   * `Session.hasCompletedTurn`: false on the launch "pane ready" idle, true only after
   * a real turn ended. Missing/false never reports.
   */
  hasCompletedTurn: boolean;
  /** The idle transition belongs to Codeman's own keep-alive/keep-warm turn. */
  keepAliveTurn: boolean;
  /** The reader's last assistant response; may be empty. */
  response: string;
  /** Hash of the response already reported for this session, if any. */
  lastReportedHash: string | null;
}

/** Stable digest used to recognise a response already reported. */
export function hashAutoReportResponse(response: string): string {
  return createHash('sha256').update(response, 'utf8').digest('hex');
}

/**
 * The whole decision, pure:
 *
 * 1. the effective setting must be ON (absent defaults to ON for a child);
 * 2. the session must have a parent, and it must not be itself;
 * 3. a real turn must have completed (the launch "pane ready" idle is not one);
 * 4. the turn must not be a keep-alive/keep-warm turn;
 * 5. the response must not be empty/whitespace;
 * 6. its hash must differ from the last reported one.
 */
export function shouldAutoReport(facts: AutoReportFacts): boolean {
  if (facts.setting === false) return false;
  const parent = facts.parentSessionId ?? null;
  if (!parent || parent === facts.sessionId) return false;
  if (facts.hasCompletedTurn !== true) return false;
  if (facts.keepAliveTurn) return false;
  if (facts.response.trim().length === 0) return false;
  return hashAutoReportResponse(facts.response) !== facts.lastReportedHash;
}

/**
 * Cut a response at the byte cap without splitting a UTF-8 code point. The report is
 * ASCII around it, and `AgentInbox` counts UTF-8 bytes too, so a multi-byte cut would
 * otherwise put a replacement character in the parent's mail.
 */
export function capAutoReportResponse(response: string): string {
  if (Buffer.byteLength(response, 'utf8') <= AUTO_REPORT_MAX_RESPONSE_BYTES) return response;
  const bytes = Buffer.from(response, 'utf8');
  let end = AUTO_REPORT_MAX_RESPONSE_BYTES;
  // `bytes[end]` is the first byte after the cut. 10xxxxxx is a continuation byte,
  // so step back until the cut sits on a character boundary (or before all of it).
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8');
}

/** The exact text posted to the parent's inbox. */
export function formatAutoReport(sessionName: string, response: string): string {
  return `${AUTO_REPORT_PREFIX}${sessionName} finished a turn\n\n${capAutoReportResponse(response)}`;
}

/** What the service needs to know about the reporting session. */
export interface AutoReportSession {
  /** `Session.parentSessionId`; absent means a user's own session. */
  parentSessionId?: string;
  /** `Session.name`, used in the report header. */
  name: string;
  /** `Session.hasCompletedTurn`: false on the launch "pane ready" idle. */
  hasCompletedTurn: boolean;
  /** `Session.keepAliveTurnActive` at the idle transition. */
  keepAliveTurn: boolean;
}

/** Result of the inbox write; mirrors `AgentInbox.post()`. */
export interface AutoReportPostResult {
  ok: boolean;
  reason?: string;
}

/** Facts the service reads at call time; every one is side-effect free. */
export interface AutoReportPorts {
  /** The raw synced `agentAutoReport` setting, read fresh per idle transition. */
  setting(): Promise<boolean | undefined>;
  /** The candidate session, or undefined once it has been deleted. */
  session(sessionId: string): AutoReportSession | undefined;
  /** The session is still idle and not working (it may have resumed during an await). */
  idle(sessionId: string): boolean;
  /** The CLI's last response through the response viewer's reader, never a re-parse. */
  lastResponse(sessionId: string): Promise<string>;
  /** Post into the parent's inbox; `ok` decides success. */
  post(parentSessionId: string, fromSessionId: string, text: string): AutoReportPostResult;
  /** Evaluate the existing inbox wake for the parent after a successful post. */
  wakeInbox(parentSessionId: string): void;
  log?(message: string): void;
}

/**
 * Stateful shell around {@link shouldAutoReport}: owns the per-session "last reported
 * response" hash and performs the one inbox write. Instantiated once per WebServer.
 */
export class AutoReportService {
  private readonly lastReported = new Map<string, string>();
  /** Sessions with a report being evaluated, so two racing idle events cannot both post. */
  private readonly inFlight = new Set<string>();
  /**
   * Sessions whose idle event arrived while an evaluation was in flight. One follow-up
   * evaluation runs after it: the event may be a new turn (the old turn started and
   * ended during an await), and dropping it outright would lose that turn's report.
   */
  private readonly rerun = new Set<string>();

  constructor(private readonly ports: AutoReportPorts) {}

  /**
   * Evaluate one idle transition. Resolves true only when a report was stored.
   * Never throws: a failed post is logged once and the hash is recorded before the
   * attempt, so neither a racing idle event nor the next one retries that response.
   */
  async maybeReport(sessionId: string): Promise<boolean> {
    // A second idle event while the first is still reading the transcript must not
    // read the same response and post it twice; evaluate once more when the first
    // finishes instead of dropping the event (a new turn may have ended meanwhile).
    if (this.inFlight.has(sessionId)) {
      this.rerun.add(sessionId);
      return false;
    }
    this.inFlight.add(sessionId);
    try {
      return await this.evaluateReport(sessionId);
    } finally {
      this.inFlight.delete(sessionId);
      if (this.rerun.delete(sessionId)) {
        void this.maybeReport(sessionId).catch((err) => {
          this.ports.log?.(`[AutoReport] ${sessionId.slice(0, 8)}: ${getErrorMessage(err)}`);
        });
      }
    }
  }

  private async evaluateReport(sessionId: string): Promise<boolean> {
    const info = this.ports.session(sessionId);
    // A user's own session is the hard no-op the default depends on: no settings
    // read, no transcript read, no inbox write.
    if (!info?.parentSessionId || info.parentSessionId === sessionId) return false;

    // The launch "pane ready" idle: never report it, even if the reader would hand
    // back startup TUI chrome. Checked before any settings or transcript read.
    if (info.hasCompletedTurn !== true) return false;

    const setting = await this.ports.setting();
    if (setting === false) return false;
    if (info.keepAliveTurn) return false;

    // The settings read can take a moment; a session that has already started its
    // next turn must not report a half-finished or previous answer.
    if (!this.ports.idle(sessionId)) return false;

    let response: string;
    try {
      response = await this.ports.lastResponse(sessionId);
    } catch {
      return false;
    }

    // The transcript read awaits too, so re-check before writing.
    if (!this.ports.idle(sessionId)) return false;

    const lastReportedHash = this.lastReported.get(sessionId) ?? null;
    if (
      !shouldAutoReport({
        setting,
        sessionId,
        parentSessionId: info.parentSessionId,
        hasCompletedTurn: info.hasCompletedTurn,
        keepAliveTurn: info.keepAliveTurn,
        response,
        lastReportedHash,
      })
    ) {
      return false;
    }

    // Record before the write: a refused/failed post still counts as the one attempt
    // for this response, so the next idle event does not retry it.
    this.lastReported.set(sessionId, hashAutoReportResponse(response));

    let result: AutoReportPostResult;
    try {
      result = this.ports.post(
        info.parentSessionId,
        sessionId,
        formatAutoReport(info.name.trim() || sessionId.slice(0, 8), response)
      );
    } catch {
      result = { ok: false };
    }
    if (!result.ok) {
      this.ports.log?.(
        `[AutoReport] could not report ${sessionId.slice(0, 8)} to parent ${info.parentSessionId.slice(0, 8)}` +
          `${result.reason ? ` (${result.reason})` : ''}; not retrying until the response changes`
      );
      return false;
    }

    this.ports.wakeInbox(info.parentSessionId);
    return true;
  }

  /** A deleted/cleaned-up session leaves no reported-response state behind. */
  forget(sessionId: string): void {
    this.lastReported.delete(sessionId);
    this.rerun.delete(sessionId);
  }

  /** Test hook: the last reported response hash for one session. */
  reportedHashFor(sessionId: string): string | undefined {
    return this.lastReported.get(sessionId);
  }

  /** Test hook: back to an empty state map. */
  resetForTests(): void {
    this.lastReported.clear();
    this.inFlight.clear();
    this.rerun.clear();
  }
}
