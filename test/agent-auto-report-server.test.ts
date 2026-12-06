/**
 * The server half of auto-report: App Settings schema/UI, the idle transition hook,
 * and the real `AutoReportService` ports reading a fake Session's parent/name/state and
 * writing the parent's inbox. The pure policy lives in `agent-auto-report.test.ts`.
 */
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebServer } from '../src/web/server.js';
import { createSessionListeners } from '../src/web/session-listener-wiring.js';
import { agentInbox } from '../src/web/agent-inbox.js';
import { sessionWaits } from '../src/web/session-wait-registry.js';
import { INBOX_WAKE_PROMPT } from '../src/web/agent-inbox-wake.js';
import { AUTO_REPORT_MAX_RESPONSE_BYTES } from '../src/web/agent-auto-report.js';
import { SettingsUpdateSchema } from '../src/web/schemas.js';
import { SseEvent } from '../src/web/sse-events.js';
import type { RoomStore } from '../src/rooms.js';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const INDEX = readFileSync(resolve(PUBLIC, 'index.html'), 'utf8');
const SETTINGS_UI = readFileSync(resolve(PUBLIC, 'settings-ui.js'), 'utf8');
const ID = 'appSettingsAgentAutoReport';
const CHILD = 'child-session';
const PARENT = 'parent-session';

type FakeSession = {
  id: string;
  name: string;
  parentSessionId?: string;
  isIdle: () => boolean;
  isWorking: boolean;
  screenBlocked: boolean;
  hasCompletedTurn: boolean;
  keepAliveTurnActive: boolean;
  writeViaMux: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
};

function fakeSession(over: Partial<FakeSession> & { id: string; name: string }): FakeSession {
  return {
    parentSessionId: undefined,
    isIdle: () => true,
    isWorking: false,
    screenBlocked: false,
    hasCompletedTurn: true,
    keepAliveTurnActive: false,
    writeViaMux: vi.fn(async () => true),
    write: vi.fn(() => true),
    ...over,
  };
}

function child(over: Partial<FakeSession> = {}): FakeSession {
  return fakeSession({ id: CHILD, name: 'worker-a', parentSessionId: PARENT, ...over });
}

function parent(over: Partial<FakeSession> = {}): FakeSession {
  return fakeSession({ id: PARENT, name: 'lead', ...over });
}

/** A constructed (not started) server with settings, sessions and the reader replaced. */
function serverWith(
  sessions: FakeSession[],
  settings: Record<string, unknown> = {},
  response = 'Implemented the parser and ran the tests.',
  options: { testMode?: boolean; reset?: boolean } = {}
) {
  const server = new WebServer(0, false, options.testMode ?? true);
  const readSettings = vi.fn(async () => settings);
  const lastResponseFor = vi.fn(async () => ({ text: response }));
  const internals = server as unknown as {
    readSettings: (forceFresh?: boolean) => Promise<Record<string, unknown>>;
    sessions: Map<string, FakeSession>;
    autoReport: { maybeReport(id: string): Promise<boolean>; resetForTests(): void };
    inboxWake: { resetForTests(): void };
  };
  internals.readSettings = readSettings;
  internals.sessions = new Map(sessions.map((session) => [session.id, session]));
  if (options.reset !== false) internals.autoReport.resetForTests();
  internals.inboxWake.resetForTests();
  (server as unknown as { lastResponseFor: typeof lastResponseFor }).lastResponseFor = lastResponseFor;
  return { server, readSettings, lastResponseFor };
}

function autoReportOf(server: WebServer) {
  return (server as unknown as { autoReport: { maybeReport(id: string): Promise<boolean> } }).autoReport;
}

function inboxTexts(sessionId: string): string[] {
  return agentInbox.read(sessionId, { receiver: false }).messages.map((message) => message.text);
}

describe('agentAutoReport setting', () => {
  beforeEach(() => agentInbox.resetForTests());
  afterEach(() => agentInbox.resetForTests());

  it('is an optional boolean in the strict settings schema, and nothing else', () => {
    expect(SettingsUpdateSchema.safeParse({ agentAutoReport: true }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ agentAutoReport: false }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({}).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ agentAutoReport: 'yes' }).success).toBe(false);
  });

  it('has one App Settings switch, loaded as on unless explicitly false and saved by id', () => {
    expect(INDEX.split(`id="${ID}"`)).toHaveLength(2);
    expect(SETTINGS_UI).toContain(`document.getElementById('${ID}').checked = settings.agentAutoReport !== false;`);
    expect(SETTINGS_UI).toContain(`agentAutoReport: document.getElementById('${ID}').checked,`);
  });
});

describe('auto-report on the idle transition', () => {
  beforeEach(() => agentInbox.resetForTests());
  afterEach(() => {
    agentInbox.resetForTests();
    vi.restoreAllMocks();
  });

  it('calls the auto-report hook once from the idle listener, and nowhere from terminal output', () => {
    const report = vi.fn();
    const session = {
      id: CHILD,
      keepAliveTurnActive: false,
      inputTokens: 0,
      outputTokens: 0,
    };
    const refs = createSessionListeners(
      session as never,
      {
        broadcast: () => {},
        batchTerminalData: () => {},
        broadcastSessionStateDebounced: () => {},
        sendPushNotifications: () => {},
        getRunSummaryTracker: () => undefined,
        keepWarmSchedule: () => {},
        autoReport: report,
        inboxWake: () => {},
      } as never
    );

    refs.terminal('chunk');
    expect(report).not.toHaveBeenCalled();
    refs.idle();
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(session);
  });

  it('reads the finished turn before the keep-warm or inbox wake can start the next one', async () => {
    let release!: () => void;
    const report = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const keepWarm = vi.fn();
    const wake = vi.fn();
    const session = {
      id: CHILD,
      keepAliveTurnActive: false,
      inputTokens: 0,
      outputTokens: 0,
    };
    const refs = createSessionListeners(
      session as never,
      {
        broadcast: () => {},
        batchTerminalData: () => {},
        broadcastSessionStateDebounced: () => {},
        sendPushNotifications: () => {},
        getRunSummaryTracker: () => undefined,
        keepWarmSchedule: keepWarm,
        autoReport: report,
        inboxWake: wake,
      } as never
    );

    refs.idle();
    expect(report).toHaveBeenCalledTimes(1);
    expect(keepWarm).not.toHaveBeenCalled();
    expect(wake).not.toHaveBeenCalled();

    release();
    await vi.waitFor(() => expect(keepWarm).toHaveBeenCalledTimes(1));
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('is a hard no-op for a session without a parent', async () => {
    const userSession = fakeSession({ id: CHILD, name: 'my-own-session' });
    const { server, readSettings, lastResponseFor } = serverWith([userSession]);

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(false);
    expect(readSettings).not.toHaveBeenCalled();
    expect(lastResponseFor).not.toHaveBeenCalled();
    expect(agentInbox.pendingCount(PARENT)).toBe(0);
    expect(agentInbox.pendingCount(CHILD)).toBe(0);
  });

  it('never reports the startup idle transition, even when the reader returns chrome', async () => {
    const { server, readSettings, lastResponseFor } = serverWith(
      [child({ hasCompletedTurn: false }), parent()],
      {},
      'startup TUI chrome'
    );

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(false);
    expect(readSettings).not.toHaveBeenCalled();
    expect(lastResponseFor).not.toHaveBeenCalled();
    expect(agentInbox.pendingCount(PARENT)).toBe(0);
  });

  it('reports the first real turn after a silent startup idle', async () => {
    const session = child({ hasCompletedTurn: false });
    const { server } = serverWith([session, parent()], {});
    const report = autoReportOf(server);

    await expect(report.maybeReport(CHILD)).resolves.toBe(false);
    expect(agentInbox.pendingCount(PARENT)).toBe(0);

    session.hasCompletedTurn = true;
    await expect(report.maybeReport(CHILD)).resolves.toBe(true);
    expect(inboxTexts(PARENT)).toHaveLength(1);
  });

  it('is disabled by an explicit false setting', async () => {
    const { server, lastResponseFor } = serverWith([child(), parent()], { agentAutoReport: false });

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(false);
    expect(lastResponseFor).not.toHaveBeenCalled();
    expect(agentInbox.pendingCount(PARENT)).toBe(0);
  });

  it('reports by default for a child, notifies a parked parent, then wakes an idle parent', async () => {
    const parentSession = parent();
    const { server, lastResponseFor } = serverWith([child(), parentSession], { agentInboxWake: true });
    const notifyInbox = vi.spyOn(sessionWaits, 'notifyInbox');

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(true);
    expect(lastResponseFor).toHaveBeenCalledTimes(1);
    expect(inboxTexts(PARENT)).toEqual([
      '[auto-report] worker-a finished a turn\n\nImplemented the parser and ran the tests.',
    ]);
    expect(notifyInbox).toHaveBeenCalledWith(PARENT);

    await vi.waitFor(() => expect(parentSession.writeViaMux).toHaveBeenCalledTimes(1));
    expect(parentSession.writeViaMux).toHaveBeenCalledWith(`${INBOX_WAKE_PROMPT}\r`);
  });

  it('does not report the same response twice', async () => {
    const { server } = serverWith([child(), parent()], {});
    const report = autoReportOf(server);

    await expect(report.maybeReport(CHILD)).resolves.toBe(true);
    await expect(report.maybeReport(CHILD)).resolves.toBe(false);
    expect(inboxTexts(PARENT)).toHaveLength(1);
  });

  it('broadcasts room:changed once per member room when an auto-report is mirrored', async () => {
    const { server } = serverWith([child(), parent()], {});
    const internals = server as unknown as {
      roomStore: RoomStore;
      broadcast: (event: string, data: unknown) => void;
    };
    const first = internals.roomStore.create({ name: 'One', memberSessionIds: [CHILD] });
    const second = internals.roomStore.create({ name: 'Two', memberSessionIds: [CHILD] });
    if (!first.ok || !second.ok) throw new Error('room create failed');

    const broadcast = vi.spyOn(internals, 'broadcast').mockImplementation(() => {});
    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(true);

    const changes = broadcast.mock.calls.filter(([event]) => event === SseEvent.RoomChanged);
    expect(changes).toHaveLength(2);
    expect(changes.map(([, data]) => (data as { roomId: string }).roomId).sort()).toEqual(
      [first.room.id, second.room.id].sort()
    );
    expect(changes.every(([, data]) => (data as { kind: string }).kind === 'result')).toBe(true);
    expect(changes.every(([, data]) => typeof (data as { messageId?: unknown }).messageId === 'string')).toBe(true);
    expect(JSON.stringify(changes)).not.toContain('Implemented the parser');
  });

  it('loads the persisted hash after a server restart, so the same response is not posted twice', async () => {
    const previous = process.env.CODEMAN_DATA_DIR;
    const dir = mkdtempSync(join(tmpdir(), 'codeman-autoreport-server-'));
    process.env.CODEMAN_DATA_DIR = dir;
    try {
      const first = serverWith([child(), parent()], {}, undefined, { testMode: false, reset: false });
      await expect(autoReportOf(first.server).maybeReport(CHILD)).resolves.toBe(true);
      expect(existsSync(join(dir, 'agent-auto-report.json'))).toBe(true);

      agentInbox.resetForTests();
      const second = serverWith([child(), parent()], {}, undefined, { testMode: false, reset: false });
      await expect(autoReportOf(second.server).maybeReport(CHILD)).resolves.toBe(false);
      expect(agentInbox.pendingCount(PARENT)).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.CODEMAN_DATA_DIR;
      else process.env.CODEMAN_DATA_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a changed response as a new turn', async () => {
    const { server, lastResponseFor } = serverWith([child(), parent()], {});
    const report = autoReportOf(server);

    await expect(report.maybeReport(CHILD)).resolves.toBe(true);
    lastResponseFor.mockResolvedValueOnce({ text: 'A different final answer.' });
    await expect(report.maybeReport(CHILD)).resolves.toBe(true);
    expect(inboxTexts(PARENT)).toHaveLength(2);
    expect(inboxTexts(PARENT)[1]).toContain('A different final answer.');
  });

  it('skips a keep-alive turn', async () => {
    const { server, lastResponseFor } = serverWith([child({ keepAliveTurnActive: true }), parent()]);

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(false);
    expect(lastResponseFor).not.toHaveBeenCalled();
    expect(agentInbox.pendingCount(PARENT)).toBe(0);
  });

  it('skips an empty response', async () => {
    const { server } = serverWith([child(), parent()], {}, '   \n');

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(false);
    expect(agentInbox.pendingCount(PARENT)).toBe(0);
  });

  it('never reports a session to itself', async () => {
    const { server, readSettings } = serverWith([child({ parentSessionId: CHILD }), parent()]);

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(false);
    expect(readSettings).not.toHaveBeenCalled();
    expect(agentInbox.pendingCount(CHILD)).toBe(0);
  });

  it('caps the posted response at 4 KiB', async () => {
    const { server } = serverWith([child(), parent()], {}, 'x'.repeat(AUTO_REPORT_MAX_RESPONSE_BYTES * 2));

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(true);
    const [text] = inboxTexts(PARENT);
    const body = text!.split('\n\n')[1]!;
    expect(Buffer.byteLength(body, 'utf8')).toBe(AUTO_REPORT_MAX_RESPONSE_BYTES);
  });

  it('does not post when the parent session is gone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { server } = serverWith([child()], {});

    await expect(autoReportOf(server).maybeReport(CHILD)).resolves.toBe(false);
    expect(agentInbox.pendingCount(PARENT)).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('[AutoReport]');
  });

  it('logs a refused inbox write once and not again for the same response', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (let i = 0; i < 200; i++) agentInbox.post(PARENT, 'filler', 'm');
    const { server } = serverWith([child(), parent()], {});
    const report = autoReportOf(server);

    await expect(report.maybeReport(CHILD)).resolves.toBe(false);
    expect(agentInbox.pendingCount(PARENT)).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);

    await expect(report.maybeReport(CHILD)).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
