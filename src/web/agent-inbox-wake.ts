/**
 * @fileoverview Opt-in inbox wake-up: decide, and send, ONE prompt when an idle
 * session has unread agent mail.
 *
 * The inbox is passive by design (`agent-inbox.ts`: nothing there reaches a pane).
 * A lead can `codeman agent assign` a durable brief, but a worker that finished a
 * turn only reads it if something starts that turn. With `agentInboxWake` ON, an
 * idle transition is that something.
 *
 * The decision is pure (`shouldWakeForInbox`) and the orchestration is this small
 * service, so both are unit-testable without a PTY:
 * - setting OFF (the default) is a no-op: no store query, no prompt, no route call;
 * - a session parked on `GET …/inbox?wait` already waits for mail, so it must not
 *   be woken (that would talk over the wait);
 * - a session is never woken for its own post, but a newer self-post does not mask
 *   older unread mail from someone else;
 * - at most one wake per session per `INBOX_WAKE_MIN_INTERVAL_MS`, and only when
 *   the unseen count GREW since the last wake. A failed send is recorded like a
 *   wake and logged once, so it is not retried on the next idle event.
 *
 * The wake is one line, deliberately: the brief is already in the inbox. The text
 * names the CLI command the agent skill teaches, not a route, so a receiver on any
 * supported CLI can act on it.
 *
 * @consumedby web/server (idle transition), web/session-listener-wiring
 * @module web/agent-inbox-wake
 */

/** The one line a woken session receives (before its carriage return). */
export const INBOX_WAKE_PROMPT = 'You have unread inbox mail. Run `codeman agent inbox`, handle it, and ack it.';

/** At most one wake per session per this span, and only on a grown unseen count. */
export const INBOX_WAKE_MIN_INTERVAL_MS = 5 * 60 * 1000;

/** What the last wake (or attempted wake) saw, kept per session in memory. */
export interface InboxWakeState {
  /** When the wake was attempted (success or failure). */
  lastWakeAt: number;
  /** Unseen count at that attempt; a later wake needs a strictly larger count. */
  lastWakeUnread: number;
}

/** Everything the pure decision needs, with no store, clock or PTY attached. */
export interface InboxWakeFacts {
  /** The synced `agentInboxWake` setting; absent/undefined is OFF. */
  enabled: boolean;
  /** The session that would be woken. */
  sessionId: string;
  /** `AgentInbox.unseenCount(sessionId)`. */
  unseen: number;
  /** `GET /api/agent-inbox/summary`'s `parked` for this session. */
  parked: boolean;
  /**
   * The pane is showing a dialog its CLI blocks on. Such a session can read as idle,
   * but a prompt typed into the dialog is the trust-dialog bug in another costume:
   * never wake it.
   */
  blocked?: boolean;
  /**
   * Sender of the newest unseen message that is not the candidate itself (the
   * candidate's own id when every unseen message is its own post; null for the user
   * or no message). When it is the candidate itself, the session posted its own mail
   * and is not woken. A newer self-post never masks older mail from someone else.
   */
  wakerSessionId?: string | null;
  /** Result of the previous attempt for this session, if any. */
  lastWake?: InboxWakeState | null;
  /** Evaluation time, epoch ms. */
  now: number;
}

/**
 * The whole wake policy, pure:
 *
 * 1. the setting must be ON;
 * 2. there must be unseen mail;
 * 3. the session must not already be parked on the inbox wait;
 * 4. the pane must not be showing a dialog its CLI blocks on;
 * 5. the session must not be the one whose post put the mail there;
 * 6. if it was woken before, `INBOX_WAKE_MIN_INTERVAL_MS` must have passed AND the
 *    unseen count must have grown (new mail, not the same unread message).
 *
 * An unseen count of 0 is handled by the caller resetting `lastWakeUnread`, so new
 * mail after an ack is a growth from zero and can wake once the rate limit allows.
 */
export function shouldWakeForInbox(facts: InboxWakeFacts): boolean {
  if (facts.enabled !== true) return false;
  if (facts.unseen <= 0) return false;
  if (facts.parked) return false;
  if (facts.blocked === true) return false;
  const waker = facts.wakerSessionId ?? null;
  if (waker !== null && waker === facts.sessionId) return false;
  const last = facts.lastWake;
  if (!last) return true;
  if (facts.now - last.lastWakeAt < INBOX_WAKE_MIN_INTERVAL_MS) return false;
  return facts.unseen > last.lastWakeUnread;
}

/** Facts the service reads at call time; every one is side-effect free. */
export interface InboxWakePorts {
  /** The synced `agentInboxWake` setting, read fresh per idle transition. */
  enabled(): Promise<boolean>;
  /** Pending unseen messages for the session. */
  unseen(sessionId: string): number;
  /** The receiver is parked on `GET …/inbox?wait` right now. */
  parked(sessionId: string): boolean;
  /** The pane is showing a dialog its CLI blocks on (see `InboxWakeFacts.blocked`). */
  blocked(sessionId: string): boolean;
  /** Sender of the newest unseen message; null for the user/none. */
  latestUnreadFrom(sessionId: string): string | null;
  /** The session is still idle and not working (it may have resumed during an await). */
  idle(sessionId: string): boolean;
  /** Deliver one prompt + Enter through the same write path the input route uses. */
  send(sessionId: string, text: string): Promise<boolean>;
  now?(): number;
  log?(message: string): void;
}

/**
 * Stateful shell around {@link shouldWakeForInbox}: owns the per-session rate state
 * and performs the one send. Instantiated once per WebServer.
 */
export class InboxWakeService {
  private readonly lastWake = new Map<string, InboxWakeState>();

  constructor(private readonly ports: InboxWakePorts) {}

  /**
   * Evaluate one idle transition. Resolves true only when a wake was sent and
   * accepted by the write path. Never throws: a failed send is logged once and the
   * attempt is recorded, so the next idle event does not retry it.
   */
  async maybeWake(sessionId: string): Promise<boolean> {
    if (!(await this.ports.enabled())) {
      // Off is a hard no-op. Drop state from an earlier ON so toggling back on
      // starts from the current inbox rather than an old wake's count.
      this.lastWake.delete(sessionId);
      return false;
    }

    const unseen = this.ports.unseen(sessionId);
    const last = this.lastWake.get(sessionId) ?? null;
    if (unseen <= 0) {
      // Acked/gone: the next message is a growth from zero. Keep lastWakeAt so the
      // five-minute floor still holds across an ack-then-new-mail burst.
      if (last && last.lastWakeUnread !== 0) this.lastWake.set(sessionId, { ...last, lastWakeUnread: 0 });
      return false;
    }

    // The setting read (and the store lookup) can take a moment. A session that has
    // already started its next turn must not get a prompt typed into it.
    if (!this.ports.idle(sessionId)) return false;

    const now = this.ports.now?.() ?? Date.now();
    if (
      !shouldWakeForInbox({
        enabled: true,
        sessionId,
        unseen,
        parked: this.ports.parked(sessionId),
        blocked: this.ports.blocked(sessionId),
        wakerSessionId: this.ports.latestUnreadFrom(sessionId),
        lastWake: last,
        now,
      })
    ) {
      return false;
    }

    // Record before the await: two idle events that race here share the floor, and a
    // rejected/failed send still counts as the one attempt for this unread count.
    this.lastWake.set(sessionId, { lastWakeAt: now, lastWakeUnread: unseen });

    let sent = false;
    try {
      sent = await this.ports.send(sessionId, `${INBOX_WAKE_PROMPT}\r`);
    } catch {
      sent = false;
    }
    if (!sent) {
      this.ports.log?.(
        `[InboxWake] could not wake ${sessionId.slice(0, 8)} (${unseen} unread); not retrying until the count grows`
      );
    }
    return sent;
  }

  /** A deleted/cleaned-up session leaves no rate state behind. */
  forget(sessionId: string): void {
    this.lastWake.delete(sessionId);
  }

  /** Test hook: the current state for one session, without mutating it. */
  stateFor(sessionId: string): InboxWakeState | undefined {
    return this.lastWake.get(sessionId);
  }

  /** Test hook: back to an empty state map. */
  resetForTests(): void {
    this.lastWake.clear();
  }
}
