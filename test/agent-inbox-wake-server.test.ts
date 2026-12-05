/**
 * The server half of the opt-in inbox wake: App Settings schema/UI, the idle
 * transition hook, and the real `InboxWakeService` ports talking to a fake Session's
 * write path. The pure policy lives in `agent-inbox-wake.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { WebServer } from '../src/web/server.js';
import { createSessionListeners } from '../src/web/session-listener-wiring.js';
import { agentInbox } from '../src/web/agent-inbox.js';
import { sessionWaits } from '../src/web/session-wait-registry.js';
import { INBOX_WAKE_PROMPT } from '../src/web/agent-inbox-wake.js';
import { SettingsUpdateSchema } from '../src/web/schemas.js';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const INDEX = readFileSync(resolve(PUBLIC, 'index.html'), 'utf8');
const SETTINGS_UI = readFileSync(resolve(PUBLIC, 'settings-ui.js'), 'utf8');
const ID = 'appSettingsAgentInboxWake';
const SESSION = 'receiver-session';
const SENDER = 'lead-session';

type FakeSession = {
  id: string;
  isIdle: () => boolean;
  isWorking: boolean;
  screenBlocked: boolean;
  writeViaMux: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
};

function fakeSession(id = SESSION, idle = true, blocked = false): FakeSession {
  return {
    id,
    isIdle: () => idle,
    isWorking: false,
    screenBlocked: blocked,
    writeViaMux: vi.fn(async () => true),
    write: vi.fn(() => true),
  };
}

/** A constructed (not started) server with the setting and session map replaced. */
function serverWith(wakeEnabled: boolean, session: FakeSession): WebServer {
  const server = new WebServer(0, false, true);
  const internals = server as unknown as {
    readSettings: (forceFresh?: boolean) => Promise<Record<string, unknown>>;
    sessions: Map<string, FakeSession>;
    inboxWake: { maybeWake(id: string): Promise<boolean>; resetForTests(): void };
  };
  internals.readSettings = async () => ({ agentInboxWake: wakeEnabled });
  internals.sessions = new Map([[session.id, session]]);
  internals.inboxWake.resetForTests();
  return server;
}

function inboxWakeOf(server: WebServer) {
  return (server as unknown as { inboxWake: { maybeWake(id: string): Promise<boolean> } }).inboxWake;
}

describe('agentInboxWake setting', () => {
  it('is an optional boolean in the strict settings schema, and nothing else', () => {
    expect(SettingsUpdateSchema.safeParse({ agentInboxWake: true }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ agentInboxWake: false }).success).toBe(true);
    expect(SettingsUpdateSchema.safeParse({ agentInboxWake: 'yes' }).success).toBe(false);
  });

  it('is exposed on the route context, so POST /inbox can reach the wake service', () => {
    const server = new WebServer(0, false, true);
    const ctx = (server as unknown as { createRouteContext(): { wakeInboxForSession?: unknown } }).createRouteContext();
    expect(typeof ctx.wakeInboxForSession).toBe('function');
  });

  it('has one App Settings switch, loaded only from an explicit true and saved by id', () => {
    expect(INDEX.split(`id="${ID}"`)).toHaveLength(2);
    expect(SETTINGS_UI).toContain(`document.getElementById('${ID}').checked = settings.agentInboxWake === true;`);
    expect(SETTINGS_UI).toContain(`agentInboxWake: document.getElementById('${ID}').checked,`);
  });
});

describe('inbox wake on the idle transition', () => {
  beforeEach(() => agentInbox.resetForTests());
  afterEach(() => agentInbox.resetForTests());

  it('calls the wake hook once from the idle listener, and nowhere from terminal output', () => {
    const wake = vi.fn();
    const session = {
      id: SESSION,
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
        inboxWake: wake,
      } as never
    );

    refs.terminal('chunk');
    expect(wake).not.toHaveBeenCalled();
    refs.idle();
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake).toHaveBeenCalledWith(session);
  });

  it('sends one prompt through writeViaMux when the setting is on and mail is unseen', async () => {
    const session = fakeSession();
    agentInbox.post(SESSION, SENDER, 'brief');
    const server = serverWith(true, session);

    await expect(inboxWakeOf(server).maybeWake(SESSION)).resolves.toBe(true);
    expect(session.writeViaMux).toHaveBeenCalledTimes(1);
    expect(session.writeViaMux).toHaveBeenCalledWith(`${INBOX_WAKE_PROMPT}\r`);
    expect(session.write).not.toHaveBeenCalled();

    // Same unread count: the second idle transition is a no-op.
    await expect(inboxWakeOf(server).maybeWake(SESSION)).resolves.toBe(false);
    expect(session.writeViaMux).toHaveBeenCalledTimes(1);
  });

  it('is byte-identical when off: no write and no fallback write', async () => {
    const session = fakeSession();
    agentInbox.post(SESSION, SENDER, 'brief');
    const server = serverWith(false, session);

    await expect(inboxWakeOf(server).maybeWake(SESSION)).resolves.toBe(false);
    expect(session.writeViaMux).not.toHaveBeenCalled();
    expect(session.write).not.toHaveBeenCalled();
  });

  it('does not wake a session for its own post', async () => {
    const session = fakeSession();
    agentInbox.post(SESSION, SESSION, 'a note to myself');
    await expect(inboxWakeOf(serverWith(true, session)).maybeWake(SESSION)).resolves.toBe(false);
    expect(session.writeViaMux).not.toHaveBeenCalled();
  });

  it('still wakes for older teammate mail behind a newer self-post', async () => {
    const session = fakeSession();
    agentInbox.post(SESSION, SENDER, 'brief');
    agentInbox.post(SESSION, SESSION, 'a note to myself');
    await expect(inboxWakeOf(serverWith(true, session)).maybeWake(SESSION)).resolves.toBe(true);
    expect(session.writeViaMux).toHaveBeenCalledWith(`${INBOX_WAKE_PROMPT}\r`);
  });

  it('does not type into a pane blocked on a CLI dialog', async () => {
    const blocked = fakeSession(SESSION, true, true);
    agentInbox.post(SESSION, SENDER, 'brief');
    await expect(inboxWakeOf(serverWith(true, blocked)).maybeWake(SESSION)).resolves.toBe(false);
    expect(blocked.writeViaMux).not.toHaveBeenCalled();
    expect(blocked.write).not.toHaveBeenCalled();
  });

  it('falls back to a direct write when the mux write fails', async () => {
    const session = fakeSession();
    session.writeViaMux.mockResolvedValue(false);
    agentInbox.post(SESSION, SENDER, 'brief');
    const server = serverWith(true, session);

    await expect(inboxWakeOf(server).maybeWake(SESSION)).resolves.toBe(true);
    expect(session.write).toHaveBeenCalledWith(`${INBOX_WAKE_PROMPT}\r`);
  });

  it('does not wake a session that is already parked or has resumed', async () => {
    const parked = fakeSession();
    const resumed = fakeSession(SESSION, false);
    agentInbox.post(SESSION, SENDER, 'brief');

    const waiter = vi.spyOn(sessionWaits, 'inboxWaiterCount').mockReturnValue(1);
    try {
      await expect(inboxWakeOf(serverWith(true, parked)).maybeWake(SESSION)).resolves.toBe(false);
      expect(parked.writeViaMux).not.toHaveBeenCalled();
    } finally {
      waiter.mockRestore();
    }

    await expect(inboxWakeOf(serverWith(true, resumed)).maybeWake(SESSION)).resolves.toBe(false);
    expect(resumed.writeViaMux).not.toHaveBeenCalled();
  });

  it('the inbox POST entry wakes an already-idle receiver without an idle transition', async () => {
    const session = fakeSession();
    agentInbox.post(SESSION, SENDER, 'brief');
    const server = serverWith(true, session);

    (server as unknown as { wakeInboxForSession(s: FakeSession): void }).wakeInboxForSession(session);
    await vi.waitFor(() => expect(session.writeViaMux).toHaveBeenCalledTimes(1));
  });

  it('the inbox POST entry is a no-op when the setting is off', async () => {
    const session = fakeSession();
    agentInbox.post(SESSION, SENDER, 'brief');
    const server = serverWith(false, session);

    (server as unknown as { wakeInboxForSession(s: FakeSession): void }).wakeInboxForSession(session);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.writeViaMux).not.toHaveBeenCalled();
    expect(session.write).not.toHaveBeenCalled();
  });
});
