/**
 * Opt-in inbox wake-up: the pure decision, the rate/unread-growth state and the one
 * prompt. No PTY, no server; the idle wiring is pinned in
 * `agent-inbox-wake-server.test.ts`.
 *
 * The cases are the acceptance list: disabled setting, no unread, already parked,
 * self-post, rate limit, unread growth, and the successful single send.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  INBOX_WAKE_MIN_INTERVAL_MS,
  INBOX_WAKE_PROMPT,
  InboxWakeService,
  shouldWakeForInbox,
  type InboxWakePorts,
} from '../src/web/agent-inbox-wake.js';

const SESSION = 'receiver-session';
const SENDER = 'lead-session';
const NOW = 1_000_000;

function facts(over: Partial<Parameters<typeof shouldWakeForInbox>[0]> = {}) {
  return {
    enabled: true,
    sessionId: SESSION,
    unseen: 1,
    parked: false,
    wakerSessionId: SENDER,
    lastWake: null,
    now: NOW,
    ...over,
  };
}

describe('shouldWakeForInbox', () => {
  it('is off when the setting is off, even with unread mail', () => {
    expect(shouldWakeForInbox(facts({ enabled: false }))).toBe(false);
  });

  it('does not wake a session with no unseen mail', () => {
    expect(shouldWakeForInbox(facts({ unseen: 0 }))).toBe(false);
  });

  it('does not wake a session already parked on the inbox wait', () => {
    expect(shouldWakeForInbox(facts({ parked: true }))).toBe(false);
  });

  it('does not type into a pane blocked on a CLI dialog', () => {
    expect(shouldWakeForInbox(facts({ blocked: true }))).toBe(false);
  });

  it('does not wake a session for its own post', () => {
    expect(shouldWakeForInbox(facts({ wakerSessionId: SESSION }))).toBe(false);
    // The user (null sender) is not the receiver, so their mail can wake it.
    expect(shouldWakeForInbox(facts({ wakerSessionId: null }))).toBe(true);
  });

  it('allows the first wake', () => {
    expect(shouldWakeForInbox(facts())).toBe(true);
  });

  it('enforces one wake per five minutes', () => {
    const lastWake = { lastWakeAt: NOW - INBOX_WAKE_MIN_INTERVAL_MS + 1, lastWakeUnread: 1 };
    expect(shouldWakeForInbox(facts({ unseen: 2, lastWake }))).toBe(false);
    expect(
      shouldWakeForInbox(
        facts({ unseen: 2, lastWake: { lastWakeAt: NOW - INBOX_WAKE_MIN_INTERVAL_MS, lastWakeUnread: 1 } })
      )
    ).toBe(true);
  });

  it('requires the unseen count to grow, not just time to pass', () => {
    const lastWake = { lastWakeAt: NOW - INBOX_WAKE_MIN_INTERVAL_MS, lastWakeUnread: 2 };
    expect(shouldWakeForInbox(facts({ unseen: 2, lastWake }))).toBe(false);
    expect(shouldWakeForInbox(facts({ unseen: 1, lastWake }))).toBe(false);
    expect(shouldWakeForInbox(facts({ unseen: 3, lastWake }))).toBe(true);
  });
});

function harness(over: Partial<InboxWakePorts> = {}) {
  const sends: Array<{ sessionId: string; text: string }> = [];
  const logs: string[] = [];
  let now = NOW;
  let seen = 1;
  const ports: InboxWakePorts = {
    enabled: async () => true,
    unseen: () => seen,
    parked: () => false,
    blocked: () => false,
    latestUnreadFrom: () => SENDER,
    idle: () => true,
    send: async (sessionId, text) => {
      sends.push({ sessionId, text });
      return true;
    },
    now: () => now,
    log: (message) => logs.push(message),
    ...over,
  };
  const service = new InboxWakeService(ports);
  return {
    service,
    sends,
    logs,
    setUnseen: (n: number) => {
      seen = n;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('InboxWakeService', () => {
  it('never touches the inbox or sends anything while the setting is off', async () => {
    const unseen = vi.fn(() => 1);
    const send = vi.fn(async () => true);
    const h = harness({ enabled: async () => false, unseen, send });
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false);
    expect(unseen).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(h.logs).toEqual([]);
  });

  it('sends the one-line prompt + Enter through the write path exactly once', async () => {
    const h = harness();
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(true);
    expect(h.sends).toEqual([{ sessionId: SESSION, text: `${INBOX_WAKE_PROMPT}\r` }]);
    expect(h.logs).toEqual([]);
    expect(h.service.stateFor(SESSION)).toEqual({ lastWakeAt: NOW, lastWakeUnread: 1 });
  });

  it('does not send twice for the same unread count', async () => {
    const h = harness();
    await h.service.maybeWake(SESSION);
    h.advance(INBOX_WAKE_MIN_INTERVAL_MS * 2);
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false);
    expect(h.sends).toHaveLength(1);
  });

  it('wakes again after five minutes only when the unread count grew', async () => {
    const h = harness();
    await h.service.maybeWake(SESSION);

    h.advance(INBOX_WAKE_MIN_INTERVAL_MS);
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false);
    expect(h.sends).toHaveLength(1);

    h.setUnseen(2);
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(true);
    expect(h.sends).toHaveLength(2);
    expect(h.service.stateFor(SESSION)).toEqual({ lastWakeAt: NOW + INBOX_WAKE_MIN_INTERVAL_MS, lastWakeUnread: 2 });
  });

  it('resets the growth baseline after an ack, keeping the five-minute floor', async () => {
    const h = harness();
    await h.service.maybeWake(SESSION);
    h.setUnseen(0);
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false);
    expect(h.service.stateFor(SESSION)).toEqual({ lastWakeAt: NOW, lastWakeUnread: 0 });

    h.setUnseen(1);
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false); // still inside 5 min
    h.advance(INBOX_WAKE_MIN_INTERVAL_MS);
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(true);
  });

  it('does not type into a session that resumed while the setting was read', async () => {
    let idle = false;
    const send = vi.fn(async () => true);
    const h = harness({ idle: () => idle, send });
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(h.service.stateFor(SESSION)).toBeUndefined();

    idle = true;
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('logs a failed send once, records the attempt, and never retries it immediately', async () => {
    const send = vi.fn(async () => false);
    const h = harness({ send });
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain('could not wake receiver');

    // Same count, even after the floor: no retry, no second log.
    h.advance(INBOX_WAKE_MIN_INTERVAL_MS * 2);
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(h.logs).toHaveLength(1);
  });

  it('treats a rejected send like a failed one', async () => {
    const h = harness({
      send: async () => {
        throw new Error('write exploded');
      },
    });
    await expect(h.service.maybeWake(SESSION)).resolves.toBe(false);
    expect(h.logs).toHaveLength(1);
    expect(h.service.stateFor(SESSION)).toEqual({ lastWakeAt: NOW, lastWakeUnread: 1 });
  });

  it('forgets rate state when a session is deleted', async () => {
    const h = harness();
    await h.service.maybeWake(SESSION);
    h.service.forget(SESSION);
    expect(h.service.stateFor(SESSION)).toBeUndefined();
  });
});
