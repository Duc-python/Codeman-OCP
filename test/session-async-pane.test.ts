/**
 * Session status detection over the ASYNC pane capture.
 *
 * The real mux now answers `capturePaneTextAsync()` instead of parking the event
 * loop in `execSync`. These tests pin the three things that must not regress:
 *
 * - a transition that needs a fresh verdict waits for the in-flight capture
 *   instead of acting on the previous screen (premature idle / typing read as
 *   work);
 * - trust-dialog auto-accept still reads the screen twice before pressing Enter;
 * - the blocked-dialog recheck still clears only after BLOCKED_CLEAR_READS
 *   readable captures.
 *
 * Fake timers drive the same timers the live server uses; the promises are
 * resolved explicitly so every test decides when the "tmux" answer lands.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { Session } from '../src/session.js';
import {
  BLOCKED_CLEAR_READS,
  BLOCKED_RECHECK_MS,
  IDLE_SILENCE_MS,
  PANE_PROBE_RECHECK_MS,
} from '../src/session-activity.js';
import type { SessionMode } from '../src/types.js';

const FIXTURES = new URL('./fixtures/codex-dialogs/', import.meta.url);
const fixture = (name: string): string => readFileSync(new URL(name, FIXTURES), 'utf8');

const TRUST_DIALOG = [
  ' Quick safety check: Is this a project you created or one you trust?',
  '',
  ' ❯ 1. Yes, I trust this folder',
  '   2. No, exit',
  '',
  ' Enter to confirm · Esc to cancel',
].join('\n');

const WORKING = '✻ Elucidating… (39s · ↓ 2.0k tokens)\n❯ \n';
const IDLE = '✻ Cooked for 2m 49s\n❯ \n';
/** Codex's composer repaint: carries the glyph that arms idle confirmation. */
const CODEX_REPAINT = '\x1b[31;1H\x1b[38;5;246m›\xa0\x1b[39m\x1b[0m';

type DeferredCapture = {
  resolve: (value: string | null) => void;
  reject: (reason: Error) => void;
};

type SessionInternals = {
  _detectInteractiveActivity(data: string): void;
  _handleTerminalOutput(data: string): void;
  _maybeAcceptTrustDialog(): void;
  _probePaneWorking(): boolean | null;
  _confirmIdle(): void;
  _interactiveStartedAt: number;
  _lastTrustDialogScanAt: number;
  _status: string;
  _isWorking: boolean;
  _lastActivityAt: number;
  _awaitingIdleConfirmation: boolean;
  _lastPaneProbeWorking: boolean | null;
  _paneProbeInFlight: Promise<boolean | null> | null;
};

type Harness = {
  session: Session;
  internals: SessionInternals;
  captures: DeferredCapture[];
  writes: string[];
};

/**
 * A mux with ONLY the async capture, which proves the session took the new path
 * (a fallback to `capturePaneText` would leave the capture list empty).
 */
function asyncPane(): Harness {
  const captures: DeferredCapture[] = [];
  const writes: string[] = [];
  const mux = {
    isAvailable: () => true,
    capturePaneTextAsync: () =>
      new Promise<string | null>((resolve, reject) => {
        captures.push({ resolve, reject });
      }),
    sendInput: (_id: string, data: string) => {
      writes.push(data);
      return Promise.resolve(true);
    },
  };
  const session = new Session({
    workingDir: '/tmp',
    mode: 'claude',
    mux,
    muxSession: { muxName: 'codeman-test', sessionId: 'test', createdAt: Date.now() },
  } as unknown as ConstructorParameters<typeof Session>[0]);
  const internals = session as unknown as SessionInternals;
  internals._interactiveStartedAt = Date.now();
  return { session, internals, captures, writes };
}

/** Let promise chains (`.then`/`.finally` on the capture) run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

function feed(session: Session, data: string): void {
  const internals = session as unknown as SessionInternals;
  internals._handleTerminalOutput(data);
  internals._detectInteractiveActivity(data);
}

describe('Session async pane probe', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the last verdict immediately and coalesces refreshes while one is in flight', async () => {
    vi.useFakeTimers();
    const h = asyncPane();

    expect(h.internals._probePaneWorking()).toBeNull();
    expect(h.captures).toHaveLength(1);
    // Within PANE_PROBE_MIN_INTERVAL_MS: the cached answer, no second child.
    expect(h.internals._probePaneWorking()).toBeNull();
    expect(h.captures).toHaveLength(1);

    h.captures[0].resolve(WORKING);
    await flush();

    expect(h.internals._lastPaneProbeWorking).toBe(true);
    expect(h.internals._probePaneWorking()).toBe(true);
    expect(h.captures).toHaveLength(1);
  });

  it('does not mark typing into the composer working when the async screen vetoes it', async () => {
    vi.useFakeTimers();
    const h = asyncPane();
    const events: string[] = [];
    h.session.on('working', () => events.push('working'));

    // Sustain the activity streak; the first capture is kicked once it does.
    for (let i = 0; i < 8; i++) {
      feed(h.session, '\x1b[31;3Hx');
      vi.advanceTimersByTime(300);
    }
    expect(h.captures).toHaveLength(1);

    h.captures[0].resolve('❯ some prompt being typed\n');
    await flush();
    for (let i = 0; i < 2; i++) {
      feed(h.session, '\x1b[31;3Hx');
      vi.advanceTimersByTime(300);
    }

    expect(events).toEqual([]);
    expect(h.session.isWorking).toBe(false);
  });

  it('waits for the refresh before concluding idle, then concludes on the idle screen', async () => {
    vi.useFakeTimers();
    const h = asyncPane();
    const events: string[] = [];
    h.session.on('idle', () => events.push('idle'));

    h.internals._status = 'busy';
    h.internals._isWorking = true;
    h.internals._awaitingIdleConfirmation = true;
    h.internals._lastActivityAt = Date.now() - IDLE_SILENCE_MS - 1000;

    h.internals._confirmIdle();
    // The old synchronous path would have read the screen and answered now.
    // The async path must not call a working pane idle while tmux is answering.
    expect(events).toEqual([]);
    expect(h.captures).toHaveLength(1);

    h.captures[0].resolve(WORKING);
    await flush();
    expect(events).toEqual([]);
    expect(h.session.status).toBe('busy');
    expect(h.session.isWorking).toBe(true);

    // The recheck takes a fresh capture, now showing the finished line.
    vi.advanceTimersByTime(PANE_PROBE_RECHECK_MS);
    expect(h.captures).toHaveLength(2);
    h.captures[1].resolve(IDLE);
    await flush();

    expect(events).toEqual(['idle']);
    expect(h.session.status).toBe('idle');
  });

  it('concludes idle after a failed capture, exactly like the synchronous null answer', async () => {
    vi.useFakeTimers();
    const h = asyncPane();
    const events: string[] = [];
    h.session.on('idle', () => events.push('idle'));

    h.internals._status = 'busy';
    h.internals._isWorking = true;
    h.internals._awaitingIdleConfirmation = true;
    h.internals._lastActivityAt = Date.now() - IDLE_SILENCE_MS - 1000;

    h.internals._confirmIdle();
    h.captures[0].resolve(null);
    await flush();

    expect(events).toEqual(['idle']);
  });
});

describe('Session async trust-dialog auto-accept', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for the async read, then presses Enter once', async () => {
    vi.useFakeTimers();
    const h = asyncPane();

    h.internals._maybeAcceptTrustDialog();
    expect(h.captures).toHaveLength(1);
    expect(h.writes).toEqual([]);

    h.captures[0].resolve(TRUST_DIALOG);
    await flush();

    expect(h.writes).toEqual(['\r']);
  });

  it('does not press anything on a normal screen', async () => {
    vi.useFakeTimers();
    const h = asyncPane();

    h.internals._maybeAcceptTrustDialog();
    h.captures[0].resolve(WORKING);
    await flush();

    expect(h.writes).toEqual([]);
  });
});

describe('Session async blocked-dialog recheck', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('raises blocked from the settle capture, then clears after two async reads', async () => {
    vi.useFakeTimers();
    const h = asyncPane();
    // The probe also needs the codex blocked pattern.
    (h.session as unknown as { mode: SessionMode }).mode = 'codex';
    h.session.on('blockedChanged', () => undefined);

    h.internals._lastActivityAt = Date.now();
    // The settle path (quiet pane, armed idle confirmation) asks the probe.
    h.internals._status = 'busy';
    h.internals._isWorking = true;
    feed(h.session, CODEX_REPAINT);
    vi.advanceTimersByTime(IDLE_SILENCE_MS + 2000);
    h.captures[0].resolve(fixture('exec-approval.txt'));
    await flush();
    expect(h.session.screenBlocked).toBe(true);

    // A repaint after the reading that saw the dialog exits the quiet-skip.
    feed(h.session, '\x1b[2;1H\x1b[K');
    vi.advanceTimersByTime(BLOCKED_RECHECK_MS);
    expect(h.captures).toHaveLength(2);
    h.captures[1].resolve(fixture('after-approve.txt'));
    await flush();
    expect(h.session.screenBlocked).toBe(true); // one miss is not a clear

    vi.advanceTimersByTime(BLOCKED_RECHECK_MS);
    expect(h.captures).toHaveLength(3);
    h.captures[2].resolve(fixture('after-approve.txt'));
    await flush();
    expect(h.session.screenBlocked).toBe(false);
    expect(BLOCKED_CLEAR_READS).toBe(2);
  });
});
