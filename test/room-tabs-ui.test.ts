/**
 * @fileoverview Room chat as a first-class tab (src/web/public/room-tabs.js).
 *
 * The Workspace modal is the room list; a row opens a tab on the main strip. The
 * tab owns the stage (`main.room-active`), paints one `#roomTabPanel`, keeps a
 * draft per open room, restores `{id, name}` pairs on boot, and drops a room the
 * server no longer returns. This harness loads the real rooms-ui.js and
 * room-tabs.js into a jsdom page; app.js's tab renderer is the only stub.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const read = (name: string) => readFileSync(resolve(PUBLIC, name), 'utf8');
const APP_SOURCE = read('app.js');
const INDEX_SOURCE = read('index.html');
const WEBVIEW_SOURCE = read('webview-tabs.js');
const ROOM_TABS_SOURCE = read('room-tabs.js');

const ROOM_A = '11111111-1111-4111-8111-111111111111';
const ROOM_B = '22222222-2222-4222-8222-222222222222';

type RoomMessage = {
  id: string;
  roomId: string;
  from: string;
  kind: string;
  text: string;
  createdAt: number;
};
type Room = {
  id: string;
  name: string;
  memberSessionIds: string[];
  messages: RoomMessage[];
  members: Array<{ id: string; name: string; mode: string; status: string; alive: boolean }>;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
};

function makeRoom(id: string, name: string, text = 'hello'): Room {
  return {
    id,
    name,
    memberSessionIds: ['s1'],
    messages: [
      {
        id: `${id}-m1`,
        roomId: id,
        from: 's1',
        kind: 'result',
        text,
        createdAt: 100,
      },
    ],
    members: [{ id: 's1', name: 'claude', mode: 'claude', status: 'working', alive: true }],
    createdAt: 1,
    updatedAt: 2,
    messageCount: 1,
  };
}

type AppInternals = {
  activeRoomId: string | null;
  roomTabOrder: string[];
  roomTabs: Map<string, Room>;
  roomTabDrafts: Map<string, { message: string; kind: string; assign: string; target: string }>;
  sessions: Map<string, { id: string; name: string; status: string }>;
  activeSessionId: string | null;
  workspaceRoom: Room | null;
  rooms: Room[];
  [key: string]: unknown;
};

function loadRoomTabs() {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <main class="main"></main>
      <div id="sessionTabs" class="session-tabs" role="tablist"></div>
      <div id="roomLayer" class="room-layer"><div id="roomTabPanel"></div></div>
      <div id="roomDetail" class="task-detail"></div>
      <div id="roomsList"></div>
      <div id="tasksModal" class="modal"></div>
      <div id="workspaceRoomsPane"><input id="roomsSearch"></div>
    </body></html>`,
    { url: 'http://localhost/', runScripts: 'outside-only' }
  );
  const { window } = dom;
  (window as unknown as { CodemanApp: unknown }).CodemanApp = function CodemanApp() {};
  (window as unknown as { escapeHtml: unknown }).escapeHtml = (value: unknown): string =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string
    );
  window.eval(`${read('rooms-ui.js')}\n${read('room-tabs.js')}`);

  const app = Object.create(
    (window as unknown as { CodemanApp: { prototype: object } }).CodemanApp.prototype
  ) as AppInternals & {
    $: (id: string) => HTMLElement | null;
    renderSessionTabs: () => void;
    renderRooms: () => void;
    openRoomTab: (id: string) => Promise<void>;
    closeRoomTab: (id: string) => void;
    initRoomTabs: () => Promise<void>;
    _hideRoomLayer: () => void;
    _onRoomChanged: (change: unknown) => void;
    _renderActiveRoomTab: (options?: { loading?: boolean }) => void;
    _refreshActiveRoomTab: (options?: { force?: boolean }) => Promise<void>;
    _roomField: (id: string) => HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    _roomDetailHtml: (room: Room, draft?: unknown) => string;
    _roomUpdateSignature: (room: Room) => string;
    renderRoomTabs: (startIndex: number) => string;
    _apiJson: (url: string, options?: unknown) => Promise<unknown>;
    showToast: (message: string, kind: string) => void;
    hideWelcome: () => void;
    showWelcome: () => void;
    closeTasks: () => void;
    _startRoomPoll: () => void;
    _syncRoomPoll: () => void;
    _scrollActiveTabIntoView: () => void;
    _hideWebviewLayer: () => void;
    _updateActiveTabImmediate: (id: string) => void;
    _isTasksModalOpen: () => boolean;
  };

  app.$ = (id: string) => window.document.getElementById(id);
  app.sessions = new Map([['s1', { id: 's1', name: 'claude', status: 'working' }]]);
  app.activeSessionId = 's1';
  app.workspaceRoom = null;
  app.rooms = [];
  app.renderSessionTabs = () => {
    const container = window.document.getElementById('sessionTabs');
    if (container) container.innerHTML = app.renderRoomTabs(0);
  };
  app.showToast = () => undefined;
  app.hideWelcome = () => undefined;
  app.showWelcome = () => undefined;
  app.closeTasks = () => undefined;
  app._startRoomPoll = () => undefined;
  app._syncRoomPoll = () => undefined;
  app._scrollActiveTabIntoView = () => undefined;
  app._hideWebviewLayer = () => undefined;
  app._updateActiveTabImmediate = () => undefined;
  app._isTasksModalOpen = () => false;

  let rooms = new Map<string, Room>();
  app._apiJson = async (url: string) => {
    const match = /^\/api\/rooms\/([^/?]+)$/.exec(url);
    if (!match) return null;
    await Promise.resolve();
    const room = rooms.get(decodeURIComponent(match[1]));
    return room ? JSON.parse(JSON.stringify(room)) : null;
  };

  return {
    app,
    window,
    dom,
    setRooms(next: Room[]) {
      rooms = new Map(next.map((room) => [room.id, room]));
      app.rooms = next;
    },
    setRoom(room: Room) {
      rooms.set(room.id, room);
    },
    field<T extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(id: string): T {
      return window.document.querySelector(`#roomTabPanel #${id}`) as T;
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('room tabs', () => {
  let harness: ReturnType<typeof loadRoomTabs>;

  beforeEach(() => {
    harness = loadRoomTabs();
  });

  afterEach(() => {
    harness.window.close();
  });

  it('opens a room from the list as a tab, not as a modal detail pane', async () => {
    harness.setRooms([makeRoom(ROOM_A, 'checkout-fix')]);
    harness.app.renderRooms();
    const list = harness.window.document.getElementById('roomsList')!;
    expect(list.innerHTML).toContain('app.openRoomTab(');
    expect(list.innerHTML).not.toContain('app.selectRoom(');
    expect(list.innerHTML).toContain('data-i18n-skip');

    let modalClosed = 0;
    harness.app.closeTasks = () => {
      modalClosed++;
    };
    await harness.app.openRoomTab(ROOM_A);
    expect(modalClosed).toBe(1);
    const main = harness.window.document.querySelector('.main')!;
    const tab = harness.window.document.querySelector('.session-tab[data-room-id]')!;
    const panel = harness.window.document.getElementById('roomTabPanel')!;

    expect(main.classList.contains('room-active')).toBe(true);
    expect(harness.app.activeRoomId).toBe(ROOM_A);
    expect(tab.getAttribute('data-id')).toBeNull();
    expect(tab.getAttribute('data-webview-id')).toBeNull();
    expect(tab.getAttribute('data-room-id')).toBe(ROOM_A);
    expect(tab.getAttribute('role')).toBe('tab');
    expect(tab.getAttribute('aria-selected')).toBe('true');
    expect(tab.classList.contains('active')).toBe(true);
    expect(tab.querySelector('.tab-room-icon svg')).not.toBeNull();
    expect(tab.querySelector('.tab-close')).not.toBeNull();
    expect(panel.innerHTML).toContain('checkout-fix');
    expect(panel.innerHTML).toContain('hello');
  });

  it('escapes the room name and message text in the tab and panel', async () => {
    harness.setRooms([makeRoom(ROOM_A, '<b>room</b>', '<img src=x onerror=alert(1)>')]);
    await harness.app.openRoomTab(ROOM_A);
    const tab = harness.window.document.querySelector('.session-tab[data-room-id]')!;
    const panel = harness.window.document.getElementById('roomTabPanel')!;

    expect(tab.querySelector('.tab-name')!.textContent).toBe('<b>room</b>');
    expect(tab.querySelector('.tab-name')!.hasAttribute('data-i18n-skip')).toBe(true);
    expect(panel.innerHTML).toContain('&lt;b&gt;room&lt;/b&gt;');
    expect(panel.innerHTML).toContain('&lt;img src=x');
    expect(panel.innerHTML).not.toContain('<img src=x');
  });

  it('persists only id and name pairs for open room tabs', async () => {
    harness.setRooms([makeRoom(ROOM_A, 'checkout-fix', 'secret report text')]);
    await harness.app.openRoomTab(ROOM_A);
    const saved = JSON.parse(harness.window.localStorage.getItem('codeman-room-tabs') || '[]');
    expect(saved).toEqual([{ id: ROOM_A, name: 'checkout-fix' }]);
    expect(JSON.stringify(saved)).not.toContain('secret report text');
  });

  it('numbers room tabs after sessions and web tabs', () => {
    harness.app.roomTabOrder = [ROOM_A];
    harness.app.roomTabs = new Map([[ROOM_A, makeRoom(ROOM_A, 'checkout-fix')]]);
    const html = harness.app.renderRoomTabs(2);
    expect(html).toContain('<span class="tab-number">3</span>');
  });

  it('keeps a separate composer draft per open room', async () => {
    harness.setRooms([makeRoom(ROOM_A, 'alpha'), makeRoom(ROOM_B, 'beta')]);
    await harness.app.openRoomTab(ROOM_A);
    harness.field<HTMLTextAreaElement>('roomMessageText').value = 'half-written A';
    harness.field<HTMLSelectElement>('roomMessageKind').value = 'decision';
    harness.field<HTMLInputElement>('roomAssignText').value = 'review A';
    harness.field<HTMLSelectElement>('roomAssignTarget').value = 's1';

    await harness.app.openRoomTab(ROOM_B);
    expect(harness.window.document.getElementById('roomTabPanel')!.innerHTML).toContain('beta');
    expect(harness.field<HTMLTextAreaElement>('roomMessageText').value).toBe('');

    harness.field<HTMLTextAreaElement>('roomMessageText').value = 'B draft';
    await harness.app.openRoomTab(ROOM_A);

    expect(harness.field<HTMLTextAreaElement>('roomMessageText').value).toBe('half-written A');
    expect(harness.field<HTMLSelectElement>('roomMessageKind').value).toBe('decision');
    expect(harness.field<HTMLInputElement>('roomAssignText').value).toBe('review A');
    expect(harness.field<HTMLSelectElement>('roomAssignTarget').value).toBe('s1');
  });

  it('refreshes the active panel on room:changed and marks inactive tabs stale', async () => {
    harness.setRooms([makeRoom(ROOM_A, 'alpha', 'old'), makeRoom(ROOM_B, 'beta')]);
    await harness.app.openRoomTab(ROOM_A);
    const updated = makeRoom(ROOM_A, 'alpha', 'new message');
    updated.messages[0].id = `${ROOM_A}-m2`;
    harness.setRoom(updated);
    harness.app._onRoomChanged({ roomId: ROOM_A, messageId: `${ROOM_A}-m2`, kind: 'result', at: 1 });
    await flush();
    expect(harness.window.document.getElementById('roomTabPanel')!.innerHTML).toContain('new message');

    await harness.app.openRoomTab(ROOM_B);
    harness.app._onRoomChanged({ roomId: ROOM_A });
    const staleTab = harness.window.document.querySelector(`.session-tab[data-room-id="${ROOM_A}"]`)!;
    expect(staleTab.classList.contains('room-tab-stale')).toBe(true);

    await harness.app.openRoomTab(ROOM_A);
    expect(
      harness.window.document
        .querySelector(`.session-tab[data-room-id="${ROOM_A}"]`)!
        .classList.contains('room-tab-stale')
    ).toBe(false);
  });

  it('closing the active tab falls back to the next room, then the session, then welcome', async () => {
    harness.setRooms([makeRoom(ROOM_A, 'alpha'), makeRoom(ROOM_B, 'beta')]);
    await harness.app.openRoomTab(ROOM_A);
    await harness.app.openRoomTab(ROOM_B);
    harness.app.closeRoomTab(ROOM_B);
    await flush();
    expect(harness.app.activeRoomId).toBe(ROOM_A);

    const fallbacks: string[] = [];
    harness.app._updateActiveTabImmediate = (id: string) => fallbacks.push(id);
    harness.app.closeRoomTab(ROOM_A);
    expect(harness.app.activeRoomId).toBeNull();
    expect(harness.window.document.querySelector('.main')!.classList.contains('room-active')).toBe(false);
    expect(fallbacks).toEqual(['s1']);

    let welcomed = 0;
    harness.app.showWelcome = () => {
      welcomed++;
    };
    harness.app.activeSessionId = null;
    harness.app.sessions = new Map();
    await harness.app.openRoomTab(ROOM_A);
    harness.app.closeRoomTab(ROOM_A);
    expect(welcomed).toBe(1);
  });

  it('leaving room mode keeps the room tabs open', async () => {
    harness.setRooms([makeRoom(ROOM_A, 'alpha')]);
    await harness.app.openRoomTab(ROOM_A);
    harness.app._hideRoomLayer();

    expect(harness.app.activeRoomId).toBeNull();
    expect(harness.window.document.querySelector('.main')!.classList.contains('room-active')).toBe(false);
    expect(harness.app.roomTabOrder).toEqual([ROOM_A]);
    expect(harness.window.document.querySelector('.session-tab[data-room-id]')).not.toBeNull();
  });

  it('restores saved room tabs and drops one the server no longer returns', async () => {
    harness.setRooms([makeRoom(ROOM_A, 'alpha')]);
    harness.window.localStorage.setItem(
      'codeman-room-tabs',
      JSON.stringify([
        { id: ROOM_A, name: 'alpha' },
        { id: '33333333-3333-4333-8333-333333333333', name: 'gone' },
      ])
    );

    await harness.app.initRoomTabs();

    expect(harness.app.roomTabOrder).toEqual([ROOM_A]);
    expect(harness.window.document.querySelectorAll('.session-tab[data-room-id]')).toHaveLength(1);
    const saved = JSON.parse(harness.window.localStorage.getItem('codeman-room-tabs') || '[]');
    expect(saved).toEqual([{ id: ROOM_A, name: 'alpha' }]);
    expect(harness.app.activeRoomId).toBeNull();
  });

  it('keeps a saved tab when boot could not reach the server', async () => {
    harness.window.localStorage.setItem('codeman-room-tabs', JSON.stringify([{ id: ROOM_A, name: 'alpha' }]));
    harness.app._apiJson = async () => null;
    (harness.app as unknown as { _api: () => Promise<null> })._api = async () => null;

    await harness.app.initRoomTabs();

    expect(harness.app.roomTabOrder).toEqual([ROOM_A]);
    expect(harness.window.document.querySelectorAll('.session-tab[data-room-id]')).toHaveLength(1);
  });

  it('drops a room tab when the server no longer returns it', async () => {
    harness.setRooms([makeRoom(ROOM_A, 'alpha')]);
    await harness.app.openRoomTab(ROOM_A);
    harness.setRooms([]);

    await harness.app._refreshActiveRoomTab({ force: true });

    expect(harness.app.activeRoomId).toBeNull();
    expect(harness.app.roomTabOrder).toEqual([]);
    expect(harness.window.document.querySelector('.session-tab[data-room-id]')).toBeNull();
    expect(harness.window.document.getElementById('roomTabPanel')!.innerHTML).toBe('');
  });

  it('is wired into the tab strip, stage exits and Alt+N numbering', () => {
    // Load order: the tab layer needs rooms-ui's detail markup and actions.
    expect(INDEX_SOURCE.indexOf('src="room-tabs.js"')).toBeGreaterThan(INDEX_SOURCE.indexOf('src="rooms-ui.js"'));
    expect(INDEX_SOURCE).toContain('id="roomLayer"');
    expect(INDEX_SOURCE).toContain('id="roomTabPanel"');

    // Both render paths append room tabs after web tabs, and the incremental
    // path notices room ids so opening/closing one forces a full rebuild.
    expect(APP_SOURCE).toContain('this.renderRoomTabs?.(_tabIdx + liveWebviews.length)');
    expect(APP_SOURCE).toContain('this.renderRoomTabs?.(_tabIdx + clusterLayout.webviewIds.length)');
    expect(APP_SOURCE).toContain('const wantedRoomIds = (this.roomTabOrder || [])');
    expect(APP_SOURCE).toContain('if (row?.dataset.roomId) return this.openRoomTab(row.dataset.roomId)');
    expect(APP_SOURCE).toContain('else if (tab.dataset.roomId) this.closeRoomTab?.(tab.dataset.roomId)');

    // Entering a session or web tab leaves room mode.
    expect(APP_SOURCE).toContain('A session tab takes the stage back from a room tab');
    expect(ROOM_TABS_SOURCE).toContain('this._updateActiveTabImmediate?.(previousSession)');
    expect(WEBVIEW_SOURCE).toContain('A dashboard takes the stage back from a room tab');
    // Alt+N continues through web tabs into room tabs.
    expect(APP_SOURCE).toContain('const roomId = (this.roomTabOrder || [])[webIdx - liveWebviews.length]');
  });
});
