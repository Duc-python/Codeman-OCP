/**
 * Auto-report a finished child turn: the pure decision, the 4 KiB cap, and the small
 * service that owns the per-session response hash. No PTY, no server; the idle wiring
 * and the real inbox write are pinned in `agent-auto-report-server.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_REPORT_MAX_RESPONSE_BYTES,
  AutoReportService,
  capAutoReportResponse,
  formatAutoReport,
  hashAutoReportResponse,
  shouldAutoReport,
  type AutoReportPorts,
  type AutoReportSession,
} from '../src/web/agent-auto-report.js';

const CHILD = 'child-session';
const PARENT = 'parent-session';
const RESPONSE = 'Implemented the parser and ran the tests.';

function facts(over: Partial<Parameters<typeof shouldAutoReport>[0]> = {}) {
  return {
    setting: undefined as boolean | undefined,
    sessionId: CHILD,
    parentSessionId: PARENT,
    hasCompletedTurn: true,
    keepAliveTurn: false,
    response: RESPONSE,
    lastReportedHash: null,
    ...over,
  };
}

describe('shouldAutoReport', () => {
  it('is off for a session without a parent, whatever the setting says', () => {
    expect(shouldAutoReport(facts({ setting: undefined, parentSessionId: undefined }))).toBe(false);
    expect(shouldAutoReport(facts({ setting: true, parentSessionId: null }))).toBe(false);
    expect(shouldAutoReport(facts({ setting: true, parentSessionId: '' }))).toBe(false);
  });

  it('defaults ON for a child (absent setting) and explicit off disables it', () => {
    expect(shouldAutoReport(facts({ setting: undefined }))).toBe(true);
    expect(shouldAutoReport(facts({ setting: true }))).toBe(true);
    expect(shouldAutoReport(facts({ setting: false }))).toBe(false);
  });

  it('never reports before a real turn (the launch pane-ready idle)', () => {
    expect(shouldAutoReport(facts({ hasCompletedTurn: false }))).toBe(false);
    expect(shouldAutoReport(facts({ hasCompletedTurn: false, response: 'startup TUI chrome' }))).toBe(false);
  });

  it('never reports a session to itself', () => {
    expect(shouldAutoReport(facts({ parentSessionId: CHILD }))).toBe(false);
  });

  it('skips a keep-alive/keep-warm turn', () => {
    expect(shouldAutoReport(facts({ keepAliveTurn: true }))).toBe(false);
  });

  it('skips an empty or whitespace-only response', () => {
    expect(shouldAutoReport(facts({ response: '' }))).toBe(false);
    expect(shouldAutoReport(facts({ response: '   \n\t' }))).toBe(false);
  });

  it('never reports the same response twice, but a changed response is new', () => {
    const hash = hashAutoReportResponse(RESPONSE);
    expect(shouldAutoReport(facts({ lastReportedHash: hash }))).toBe(false);
    expect(shouldAutoReport(facts({ lastReportedHash: hash, response: `${RESPONSE} Done.` }))).toBe(true);
  });

  it('hashes by exact bytes, so whitespace or a suffix is a different response', () => {
    const hash = hashAutoReportResponse(RESPONSE);
    expect(hashAutoReportResponse(` ${RESPONSE}`)).not.toBe(hash);
    expect(hashAutoReportResponse(`${RESPONSE}\n`)).not.toBe(hash);
  });
});

describe('formatAutoReport', () => {
  it('is the marker, the session name, the turn line, a blank line and the response', () => {
    expect(formatAutoReport('worker-a', RESPONSE)).toBe(`[auto-report] worker-a finished a turn\n\n${RESPONSE}`);
  });

  it('leaves a response of exactly the cap byte-for-byte', () => {
    const response = 'a'.repeat(AUTO_REPORT_MAX_RESPONSE_BYTES);
    expect(formatAutoReport('w', response)).toBe(`[auto-report] w finished a turn\n\n${response}`);
  });

  it('caps the response at 4 KiB without splitting a multi-byte character', () => {
    const response = 'a'.repeat(AUTO_REPORT_MAX_RESPONSE_BYTES - 1) + 'é';
    const capped = capAutoReportResponse(response);
    expect(Buffer.byteLength(capped, 'utf8')).toBe(AUTO_REPORT_MAX_RESPONSE_BYTES - 1);
    expect(capped).toBe('a'.repeat(AUTO_REPORT_MAX_RESPONSE_BYTES - 1));

    const fourByte = 'a'.repeat(AUTO_REPORT_MAX_RESPONSE_BYTES - 2) + '😀';
    const cappedFour = capAutoReportResponse(fourByte);
    expect(Buffer.byteLength(cappedFour, 'utf8')).toBeLessThanOrEqual(AUTO_REPORT_MAX_RESPONSE_BYTES);
    expect(cappedFour.endsWith('\uFFFD')).toBe(false);
  });
});

function harness(over: Partial<AutoReportPorts> = {}) {
  const posts: Array<{ parentId: string; fromId: string; text: string }> = [];
  const wakes: string[] = [];
  const logs: string[] = [];
  let setting: boolean | undefined = undefined;
  let info: AutoReportSession | undefined = {
    parentSessionId: PARENT,
    name: 'worker-a',
    hasCompletedTurn: true,
    keepAliveTurn: false,
  };
  let response = RESPONSE;
  let idle = true;
  const ports: AutoReportPorts = {
    setting: async () => setting,
    session: () => info,
    idle: () => idle,
    lastResponse: async () => response,
    post: (parentId, fromId, text) => {
      posts.push({ parentId, fromId, text });
      return { ok: true };
    },
    wakeInbox: (parentId) => wakes.push(parentId),
    log: (message) => logs.push(message),
    ...over,
  };
  const service = new AutoReportService(ports);
  return {
    service,
    posts,
    wakes,
    logs,
    setSetting: (value: boolean | undefined) => {
      setting = value;
    },
    setInfo: (value: AutoReportSession | undefined) => {
      info = value;
    },
    setResponse: (value: string) => {
      response = value;
    },
    setIdle: (value: boolean) => {
      idle = value;
    },
  };
}

describe('AutoReportService', () => {
  it('is a hard no-op without a parent: no setting, transcript or inbox access', async () => {
    const setting = vi.fn(async () => true);
    const lastResponse = vi.fn(async () => RESPONSE);
    const post = vi.fn(() => ({ ok: true }));
    const h = harness({
      setting,
      lastResponse,
      post,
      session: () => ({ name: 'user-session', hasCompletedTurn: false, keepAliveTurn: false }),
    });

    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(setting).not.toHaveBeenCalled();
    expect(lastResponse).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(h.wakes).toEqual([]);
  });

  it('never reports a startup idle, even when the reader returns text', async () => {
    const setting = vi.fn(async () => true);
    const lastResponse = vi.fn(async () => 'startup TUI chrome');
    const h = harness({
      setting,
      lastResponse,
      session: () => ({
        parentSessionId: PARENT,
        name: 'worker-a',
        hasCompletedTurn: false,
        keepAliveTurn: false,
      }),
    });

    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(setting).not.toHaveBeenCalled();
    expect(lastResponse).not.toHaveBeenCalled();
    expect(h.posts).toEqual([]);
  });

  it('does not read the transcript when the setting is explicitly off', async () => {
    const lastResponse = vi.fn(async () => RESPONSE);
    const h = harness({ setting: async () => false, lastResponse });
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(lastResponse).not.toHaveBeenCalled();
    expect(h.posts).toEqual([]);
  });

  it('posts the exact report to the parent and wakes it once', async () => {
    const h = harness();
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(true);
    expect(h.posts).toEqual([
      { parentId: PARENT, fromId: CHILD, text: `[auto-report] worker-a finished a turn\n\n${RESPONSE}` },
    ]);
    expect(h.wakes).toEqual([PARENT]);
    expect(h.logs).toEqual([]);
    expect(h.service.reportedHashFor(CHILD)).toBe(hashAutoReportResponse(RESPONSE));
  });

  it('uses the session id prefix when the session has no name', async () => {
    const h = harness({
      session: () => ({ parentSessionId: PARENT, name: '  ', hasCompletedTurn: true, keepAliveTurn: false }),
    });
    await h.service.maybeReport(CHILD);
    expect(h.posts[0]?.text.startsWith(`[auto-report] ${CHILD.slice(0, 8)} finished a turn\n\n`)).toBe(true);
  });

  it('does not double-post when two idle events race', async () => {
    const h = harness();
    const first = h.service.maybeReport(CHILD);
    const second = h.service.maybeReport(CHILD);
    await expect(Promise.all([first, second])).resolves.toEqual([true, false]);
    expect(h.posts).toHaveLength(1);
    expect(h.wakes).toEqual([PARENT]);
  });

  it('re-evaluates an idle event that arrived while a report was in flight', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let calls = 0;
    const setting = vi.fn(
      () =>
        new Promise<boolean | undefined>((resolve) => {
          calls += 1;
          if (calls === 1) releaseFirst = () => resolve(true);
          else releaseSecond = () => resolve(true);
        })
    );
    const h = harness({ setting });

    const first = h.service.maybeReport(CHILD);
    await Promise.resolve(); // let the first evaluation reach the settings read
    h.setIdle(false);
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    releaseFirst();
    await expect(first).resolves.toBe(false);

    // The dropped idle event belonged to a second turn; the follow-up must see it.
    h.setIdle(true);
    h.setResponse('the second turn');
    await vi.waitFor(() => expect(releaseSecond).toBeTypeOf('function'));
    releaseSecond();
    await vi.waitFor(() => expect(h.posts).toHaveLength(1));
    expect(h.posts[0]?.text).toContain('the second turn');
  });

  it('never reports the same response twice, and reports a later turn once', async () => {
    const h = harness();
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(true);
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(h.posts).toHaveLength(1);

    h.setResponse('A different final answer.');
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(true);
    expect(h.posts).toHaveLength(2);
    expect(h.posts[1]?.text).toContain('A different final answer.');
  });

  it('skips a keep-alive turn without reading the transcript', async () => {
    const lastResponse = vi.fn(async () => RESPONSE);
    const h = harness({
      session: () => ({ parentSessionId: PARENT, name: 'worker-a', hasCompletedTurn: true, keepAliveTurn: true }),
      lastResponse,
    });
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(lastResponse).not.toHaveBeenCalled();
    expect(h.posts).toEqual([]);
  });

  it('skips an empty response', async () => {
    const h = harness();
    h.setResponse('');
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(h.posts).toEqual([]);
  });

  it('does not report a session that resumed while the setting was read', async () => {
    let resumed = false;
    const lastResponse = vi.fn(async () => RESPONSE);
    const h = harness({
      setting: async () => {
        resumed = true;
        return true;
      },
      idle: () => !resumed,
      lastResponse,
    });
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(lastResponse).not.toHaveBeenCalled();
    expect(h.posts).toEqual([]);
  });

  it('does not report a session that resumed while the transcript was read', async () => {
    let resumed = false;
    const h = harness({
      idle: () => !resumed,
      lastResponse: async () => {
        resumed = true;
        return RESPONSE;
      },
    });
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(h.posts).toEqual([]);
  });

  it('caps the response in the posted message', async () => {
    const h = harness();
    h.setResponse('x'.repeat(AUTO_REPORT_MAX_RESPONSE_BYTES * 2));
    await h.service.maybeReport(CHILD);
    const body = h.posts[0]!.text.split('\n\n')[1]!;
    expect(Buffer.byteLength(body, 'utf8')).toBe(AUTO_REPORT_MAX_RESPONSE_BYTES);
  });

  it('logs a failed post once, records the attempt, and does not retry that response', async () => {
    const log = vi.fn();
    const post = vi.fn(() => ({ ok: false, reason: 'inbox-full-count' }));
    const h = harness({ post, log });
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain('could not report');
    expect(log.mock.calls[0]?.[0]).toContain('inbox-full-count');
    expect(h.wakes).toEqual([]);

    // Same response later: no retry, no second log.
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('treats a thrown post like a failed one', async () => {
    const log = vi.fn();
    const h = harness({
      post: () => {
        throw new Error('store exploded');
      },
      log,
    });
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(log).toHaveBeenCalledTimes(1);
    expect(h.service.reportedHashFor(CHILD)).toBe(hashAutoReportResponse(RESPONSE));
  });

  it('retries after a failure only when the response changed', async () => {
    const post = vi
      .fn()
      .mockReturnValueOnce({ ok: false, reason: 'inbox-full-bytes' })
      .mockReturnValueOnce({ ok: true });
    const h = harness({ post });
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    h.setResponse('A new answer after the inbox was drained.');
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(2);
    expect(h.wakes).toEqual([PARENT]);
  });

  it('forgets the reported response when a session is deleted', async () => {
    const h = harness();
    await h.service.maybeReport(CHILD);
    h.service.forget(CHILD);
    expect(h.service.reportedHashFor(CHILD)).toBeUndefined();
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(true);
  });
});
