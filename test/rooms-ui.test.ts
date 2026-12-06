/** @fileoverview Control Room panel rendering (src/web/public/rooms-ui.js). */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

class FakeClassList {
  private readonly set = new Set<string>();
  add(name: string): void {
    this.set.add(name);
  }
  remove(name: string): void {
    this.set.delete(name);
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
  toggle(name: string, force?: boolean): void {
    const on = force === undefined ? !this.set.has(name) : force;
    if (on) this.set.add(name);
    else this.set.delete(name);
  }
}

class FakeElement {
  innerHTML = '';
  value = '';
  textContent = '';
  hidden = false;
  checked = false;
  readonly classList = new FakeClassList();
  readonly attrs: Record<string, string> = {};
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
  toggleAttribute(name: string, force?: boolean): void {
    if (name === 'hidden') this.hidden = force === undefined ? !this.hidden : force;
  }
  focus(): void {}
}

function loadRoomsUi() {
  const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/rooms-ui.js'), 'utf8');
  const elements: Record<string, FakeElement> = {};
  for (const id of [
    'tasksModal',
    'workspaceTasksPane',
    'workspaceRoomsPane',
    'workspaceTabTasks',
    'workspaceTabRooms',
    'newTaskBtn',
    'newRoomBtn',
    'roomsSearch',
    'roomsList',
    'roomDetail',
    'roomCreateModal',
    'roomNameInput',
    'roomMemberList',
    'roomCreateError',
    'roomAssignTarget',
    'roomAssignText',
    'roomMessageText',
    'roomMessageKind',
  ]) {
    elements[id] = new FakeElement();
  }
  const escapeHtml = (value: unknown): string =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string
    );
  const CodemanApp = function CodemanApp() {};
  const intervals: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const context = vm.createContext({
    console,
    CodemanApp,
    escapeHtml,
    document: { getElementById: (id: string) => elements[id] ?? null },
    window: {},
    navigator: {},
    localStorage: { getItem: () => null, setItem: () => undefined },
    encodeURIComponent,
    setInterval: (fn: () => void, ms: number) => {
      intervals.push({ fn, ms, cleared: false });
      return intervals.length;
    },
    clearInterval: (id: number) => {
      const timer = intervals[id - 1];
      if (timer) timer.cleared = true;
    },
  });
  vm.runInContext(source, context);
  const app = Object.create((CodemanApp as unknown as { prototype: object }).prototype) as {
    rooms: unknown[];
    workspaceRoom: unknown;
    workspaceTab?: string;
    sessions: Map<string, unknown>;
    renderRooms: () => void;
    renderRoomDetail: () => void;
    _roomMessageHtml: (message: unknown) => string;
    showWorkspaceTab: (tab: string) => Promise<void>;
    _onRoomChanged: (change: unknown) => void;
    _refreshOpenRoom: () => Promise<void>;
    _startRoomPoll: () => void;
    _stopRoomPoll: () => void;
    openRoomTask: () => Promise<void>;
  };
  app.rooms = [];
  app.workspaceRoom = null;
  app.sessions = new Map();
  return { app, elements, intervals };
}

const room = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'checkout-fix',
  memberSessionIds: ['s1', 's2'],
  messageCount: 3,
  lastMessageAt: Date.now(),
  createdAt: 1000,
  updatedAt: Date.now(),
  messages: [
    {
      id: 'm1',
      roomId: '11111111-1111-4111-8111-111111111111',
      from: 's1',
      kind: 'request',
      text: 'Codex, review the timeout change.',
      createdAt: Date.now() - 60_000,
    },
    {
      id: 'm2',
      roomId: '11111111-1111-4111-8111-111111111111',
      from: 'human:alice',
      kind: 'decision',
      text: 'Ship it after tests pass.',
      createdAt: Date.now() - 30_000,
    },
  ],
  members: [
    { id: 's1', name: 'claude', mode: 'claude', status: 'working', alive: true },
    { id: 's2', name: 'codex', mode: 'codex', status: 'waiting', alive: true },
    { id: 's3', name: 'gone', mode: 'shell', status: 'stopped', alive: false },
  ],
};

describe('rooms UI', () => {
  it('lists rooms with member and message counts, escaping the name', () => {
    const { app, elements } = loadRoomsUi();
    app.rooms = [room, { ...room, id: '22222222-2222-4222-8222-222222222222', name: '<b>x</b>', memberSessionIds: [] }];
    app.renderRooms();

    const html = elements.roomsList.innerHTML;
    expect(html).toContain('checkout-fix');
    expect(html).toContain('2 members');
    expect(html).toContain('3 messages');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(html).not.toContain('<b>x</b>');
  });

  it('renders roster, log, assign and composer, escaping message text', () => {
    const { app, elements } = loadRoomsUi();
    app.workspaceRoom = { ...room, messages: [{ ...room.messages[0], text: '<img src=x onerror=alert(1)>' }] };
    app.sessions.set('s1', { id: 's1', name: 'claude', status: 'working' });
    app.renderRoomDetail();

    const html = elements.roomDetail.innerHTML;
    expect(html).toContain('checkout-fix');
    expect(html).toContain('claude');
    expect(html).toContain('Request');
    expect(html).toContain('All members');
    expect(html).toContain('roomAssignTarget');
    expect(html).toContain('roomMessageText');
    expect(html).toContain('Export Markdown');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
    // Offline members stay listed but disabled.
    expect(html).toContain('(offline)');
  });

  it('resolves human senders without exposing the human: prefix', () => {
    const { app } = loadRoomsUi();
    app.sessions.set('s2', { id: 's2', name: 'codex', status: 'idle' });
    const human = app._roomMessageHtml({ from: 'human:alice', kind: 'note', text: 'hello', createdAt: Date.now() });
    const agent = app._roomMessageHtml({ from: 's2', kind: 'status', text: 'working', createdAt: Date.now() });
    expect(human).toContain('alice');
    expect(human).not.toContain('human:alice');
    expect(agent).toContain('codex');
  });

  it('renders composer drafts into the shared detail HTML', () => {
    const { app, elements } = loadRoomsUi();
    app.workspaceRoom = room;
    (app as unknown as { _renderedRoomId: string })._renderedRoomId = room.id;
    elements.roomMessageText.value = 'half-written';
    elements.roomMessageKind.value = 'decision';
    elements.roomAssignText.value = 'review the timeout';
    elements.roomAssignTarget.value = 's1';

    app.renderRoomDetail();

    const html = elements.roomDetail.innerHTML;
    expect(html).toContain('>half-written</textarea>');
    expect(html).toContain('<option value="decision" selected>');
    expect(html).toContain('value="review the timeout"');
    expect(html).toContain('<option value="s1" selected>');
  });

  it('computes a change signature from the last message and roster states', () => {
    const { app } = loadRoomsUi();
    const signature = (app as unknown as { _roomUpdateSignature: (room: unknown) => string })._roomUpdateSignature;
    const base = signature(room);
    expect(signature({ ...room })).toBe(base);
    expect(signature({ ...room, messages: [...room.messages, { ...room.messages[1], id: 'm3' }] })).not.toBe(base);
    expect(
      signature({ ...room, members: [{ ...room.members[0], status: 'idle' }, ...room.members.slice(1)] })
    ).not.toBe(base);
  });

  it('refreshes the open room and the list on room:changed, and only the list otherwise', () => {
    const { app } = loadRoomsUi();
    const calls: string[] = [];
    const internals = app as unknown as {
      _isTasksModalOpen: () => boolean;
      _refreshOpenRoom: () => Promise<void>;
      _loadRooms: () => Promise<void>;
    };
    internals._isTasksModalOpen = () => true;
    internals._refreshOpenRoom = async () => {
      calls.push('refresh');
    };
    internals._loadRooms = async () => {
      calls.push('list');
    };
    app.workspaceTab = 'rooms';
    app.workspaceRoom = { id: 'room-1' };

    app._onRoomChanged({ roomId: 'room-1', messageId: 'm1', kind: 'note', at: 1 });
    expect(calls).toEqual(['refresh', 'list']);

    calls.length = 0;
    app._onRoomChanged({ roomId: 'room-2', messageId: 'm2', kind: 'note', at: 2 });
    expect(calls).toEqual(['list']);

    calls.length = 0;
    internals._isTasksModalOpen = () => false;
    app._onRoomChanged({ roomId: 'room-1' });
    expect(calls).toEqual([]);
  });

  it('keeps a 30s safety poll and clears it when the Rooms tab closes', async () => {
    const { app, intervals } = loadRoomsUi();
    (app as unknown as { _loadRooms: () => Promise<void> })._loadRooms = async () => undefined;

    await app.showWorkspaceTab('rooms');
    expect(intervals).toHaveLength(1);
    expect(intervals[0].ms).toBe(30_000);
    expect(intervals[0].cleared).toBe(false);

    await app.showWorkspaceTab('tasks');
    expect(intervals[0].cleared).toBe(true);
  });

  it('polls a room tab even while the Workspace modal is closed', () => {
    const { app, intervals } = loadRoomsUi();
    const internals = app as unknown as {
      activeRoomId: string | null;
      workspaceTab: string;
      _startRoomPoll: () => void;
      _stopRoomPoll: () => void;
      _syncRoomPoll: () => void;
      _refreshActiveRoomTab: () => Promise<void>;
    };
    let refreshed = 0;
    internals._refreshActiveRoomTab = async () => {
      refreshed++;
    };
    internals.activeRoomId = 'room-1';
    internals.workspaceTab = 'rooms';

    internals._startRoomPoll();
    expect(intervals).toHaveLength(1);
    // Closing the modal (tasks-ui calls _stopRoomPoll) must not stop the tab's poll.
    internals._stopRoomPoll();
    expect(intervals[0].cleared).toBe(false);

    intervals[0].fn();
    expect(refreshed).toBe(1);

    internals.activeRoomId = null;
    internals.workspaceTab = 'tasks';
    internals._syncRoomPoll();
    expect(intervals[0].cleared).toBe(true);
  });

  it('shows the linked task and opens it from the room pane', async () => {
    const { app, elements } = loadRoomsUi();
    app.workspaceRoom = { ...room, taskId: 'tsk_0123456789abcdef' };
    app.renderRoomDetail();
    expect(elements.roomDetail.innerHTML).toContain('tsk_0123456789abcdef');
    expect(elements.roomDetail.innerHTML).toContain('Open task');

    const selected: string[] = [];
    (app as unknown as { showWorkspaceTab: (tab: string) => Promise<void> }).showWorkspaceTab = async () => undefined;
    (app as unknown as { selectTask: (id: string) => Promise<void> }).selectTask = async (id) => {
      selected.push(id);
    };
    await app.openRoomTask();
    expect(selected).toEqual(['tsk_0123456789abcdef']);
  });

  it('switches panes and swaps the New Task / New Room buttons', async () => {
    const { app, elements } = loadRoomsUi();
    const loads: string[] = [];
    (app as unknown as { _loadRooms: () => Promise<void> })._loadRooms = async () => {
      loads.push('rooms');
    };

    await app.showWorkspaceTab('rooms');
    expect(elements.workspaceTasksPane.hidden).toBe(true);
    expect(elements.workspaceRoomsPane.hidden).toBe(false);
    expect(elements.newTaskBtn.hidden).toBe(true);
    expect(elements.newRoomBtn.hidden).toBe(false);
    expect(elements.roomDetail.hidden).toBe(true);
    expect(loads).toEqual(['rooms']);

    await app.showWorkspaceTab('tasks');
    expect(elements.workspaceTasksPane.hidden).toBe(false);
    expect(elements.workspaceRoomsPane.hidden).toBe(true);
    expect(elements.roomDetail.hidden).toBe(false);
    expect(elements.newTaskBtn.hidden).toBe(false);
    expect(elements.newRoomBtn.hidden).toBe(true);
  });

  it('reports only delivered members after an assignment, not failed ones', async () => {
    const { app, elements } = loadRoomsUi();
    const toasts: Array<[string, string]> = [];
    app.workspaceRoom = room;
    elements.roomAssignText.value = 'Review the timeout change';
    elements.roomAssignTarget.value = '__all__';
    (app as unknown as { showToast: (message: string, kind: string) => void }).showToast = (message, kind) => {
      toasts.push([message, kind]);
    };
    (app as unknown as { _apiJson: () => Promise<unknown> })._apiJson = async () => ({
      assigned: [
        { sessionId: 's1', posted: true, sent: true },
        { sessionId: 's2', posted: true, sent: false },
        { sessionId: 's3', posted: false, sent: false, error: 'the session is not live' },
      ],
    });
    (app as unknown as { selectRoom: () => Promise<void> }).selectRoom = async () => undefined;

    await (app as unknown as { assignRoomBrief: () => Promise<void> }).assignRoomBrief();
    expect(toasts).toEqual([['Assigned to 2 members, 1 failed', 'warning']]);
    expect(elements.roomAssignText.value).toBe('');
  });
});
