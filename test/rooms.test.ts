/**
 * @fileoverview Control Room model and store (`src/rooms.ts`): bounds, read/restore,
 * parked waits, report mirroring, digest truncation and the Markdown export.
 *
 * Pure: no route, no disk. Persistence gets its own file (`room-store.test.ts`).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  RoomStore,
  assignmentTextRefusal,
  buildAssignmentBrief,
  buildAssignmentPrompt,
  buildRoomDigest,
  buildRoomExportMarkdown,
  isRoomMessageKind,
  MAX_ROOMS,
  MAX_ROOM_MEMBERS,
  MAX_ROOM_MESSAGES,
  MAX_ROOM_MESSAGE_BYTES,
  ROOM_DIGEST_MAX_BYTES,
  ROOM_DIGEST_MAX_MESSAGES,
  type RoomMessage,
  type Room,
} from '../src/rooms.js';

let clock = 1_700_000_000_000;
const now = () => ++clock;

function makeStore(): RoomStore {
  return new RoomStore(now);
}

function createRoom(store: RoomStore, members: string[] = ['session-a']): Room {
  const result = store.create({ name: 'Room one', taskId: 'task-1', memberSessionIds: members });
  if (!result.ok) throw new Error(`create failed: ${result.reason}`);
  return result.room;
}

function post(store: RoomStore, roomId: string, text: string, from = 'session-a', kind = 'note' as const) {
  const result = store.post(roomId, { from, kind, text });
  if (!result.ok) throw new Error(`post failed: ${result.reason}`);
  return result;
}

describe('RoomStore create/list/get', () => {
  let store: RoomStore;

  beforeEach(() => {
    clock = 1_700_000_000_000;
    store = makeStore();
  });

  it('creates a room with deduped members and returns it from list/get', () => {
    const result = store.create({
      name: '  Alpha  ',
      taskId: ' task-9 ',
      memberSessionIds: ['a', 'a', ' b ', ''],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.room.name).toBe('Alpha');
    expect(result.room.taskId).toBe('task-9');
    expect(result.room.memberSessionIds).toEqual(['a', 'b']);

    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: result.room.id, name: 'Alpha', messageCount: 0, lastMessageAt: null });

    const got = store.get(result.room.id);
    expect(got?.messages).toEqual([]);
    expect(got?.memberSessionIds).toEqual(['a', 'b']);
  });

  it('refuses an empty name, too long a name, too many members and the room limit', () => {
    expect(store.create({ name: '   ' })).toEqual({ ok: false, reason: 'empty-name' });
    expect(store.create({ name: 'x'.repeat(121) })).toEqual({ ok: false, reason: 'name-too-long' });
    expect(
      store.create({ name: 'big', memberSessionIds: Array.from({ length: MAX_ROOM_MEMBERS + 1 }, (_, i) => `s${i}`) })
    ).toEqual({ ok: false, reason: 'too-many-members' });

    for (let i = 0; i < MAX_ROOMS; i++) {
      expect(store.create({ name: `room ${i}` }).ok).toBe(true);
    }
    expect(store.create({ name: 'one too many' })).toEqual({ ok: false, reason: 'room-limit' });
  });

  it('returns copies, so a caller cannot mutate the store through a read', () => {
    const room = createRoom(store);
    post(store, room.id, 'hello');
    const first = store.get(room.id)!;
    first.messages[0].text = 'tampered';
    first.memberSessionIds.push('intruder');
    expect(store.get(room.id)?.messages[0].text).toBe('hello');
    expect(store.get(room.id)?.memberSessionIds).toEqual(['session-a']);
  });

  it('sorts the list by last activity, newest first', () => {
    const a = createRoom(store);
    const b = createRoom(store, ['session-b']);
    post(store, a.id, 'wake a');
    expect(store.list().map((room) => room.id)).toEqual([a.id, b.id]);
  });
});

describe('RoomStore messages', () => {
  let store: RoomStore;
  let room: Room;

  beforeEach(() => {
    clock = 1_700_000_000_000;
    store = makeStore();
    room = createRoom(store);
  });

  it('keeps the newest MAX_ROOM_MESSAGES and reports how many were dropped', () => {
    for (let i = 0; i < MAX_ROOM_MESSAGES; i++) post(store, room.id, `message ${i}`);
    expect(store.get(room.id)?.messages).toHaveLength(MAX_ROOM_MESSAGES);

    const overflow = post(store, room.id, 'the newest');
    expect(overflow.dropped).toBe(1);
    const messages = store.get(room.id)!.messages;
    expect(messages).toHaveLength(MAX_ROOM_MESSAGES);
    expect(messages[0].text).toBe('message 1');
    expect(messages[messages.length - 1].text).toBe('the newest');
  });

  it('refuses empty text, an oversized message, an invalid kind and an unknown room', () => {
    expect(store.post(room.id, { from: 'a', kind: 'note', text: '   ' })).toEqual({ ok: false, reason: 'empty' });
    expect(store.post(room.id, { from: 'a', kind: 'note', text: 'x'.repeat(MAX_ROOM_MESSAGE_BYTES + 1) })).toEqual({
      ok: false,
      reason: 'too-large',
    });
    expect(store.post(room.id, { from: 'a', kind: 'bogus' as never, text: 'x' })).toEqual({
      ok: false,
      reason: 'invalid-kind',
    });
    expect(store.post('missing', { from: 'a', kind: 'note', text: 'x' })).toEqual({ ok: false, reason: 'not-found' });
  });

  it('walks the log by id: since, limit and hasMore', () => {
    const one = post(store, room.id, 'one').message;
    post(store, room.id, 'two');
    post(store, room.id, 'three');

    expect(store.messagesAfter(room.id).messages.map((m) => m.text)).toEqual(['one', 'two', 'three']);
    expect(store.messagesAfter(room.id, one.id).messages.map((m) => m.text)).toEqual(['two', 'three']);
    expect(store.messagesAfter(room.id, undefined, 2)).toMatchObject({ hasMore: false });
    expect(store.messagesAfter(room.id, one.id, 1).messages.map((m) => m.text)).toEqual(['two']);
    expect(store.messagesAfter(room.id, one.id, 1).hasMore).toBe(true);
    // A stale/unseen id reads from the start rather than silently nothing.
    expect(store.messagesAfter(room.id, 'gone').messages).toHaveLength(3);
  });

  it('mirrors a report only into rooms that contain the reporter', () => {
    const changes: Array<Record<string, unknown>> = [];
    store.onMirrored = (change) => changes.push({ ...change });
    const other = store.create({ name: 'Other', memberSessionIds: ['session-b'] });
    expect(other.ok).toBe(true);
    const mirrored = store.mirrorReport('session-a', 'done: tests pass');
    expect(mirrored).toBe(1);
    const messages = store.get(room.id)!.messages;
    expect(messages[messages.length - 1]).toMatchObject({
      from: 'session-a',
      kind: 'result',
      text: 'done: tests pass',
      taskId: 'task-1',
    });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ roomId: room.id, from: 'session-a', kind: 'result' });
    expect(changes[0].messageId).toBe(messages[messages.length - 1].id);
    expect(changes[0].at).toBe(messages[messages.length - 1].createdAt);
    expect(JSON.stringify(changes[0])).not.toContain('done: tests pass');

    expect(store.mirrorReport('stranger', 'not mine')).toBe(0);
    expect(changes).toHaveLength(1);
  });

  it('emits one mirror event per member room and none for a rejected report', () => {
    const second = store.create({ name: 'Second', memberSessionIds: ['session-a'] });
    if (!second.ok) throw new Error(second.reason);
    const changes: Array<Record<string, unknown>> = [];
    store.onMirrored = (change) => changes.push({ ...change });

    expect(store.mirrorReport('session-a', 'first')).toBe(2);
    expect(changes.map((change) => change.roomId).sort()).toEqual([room.id, second.room.id].sort());
    expect(changes.every((change) => change.kind === 'result')).toBe(true);

    changes.length = 0;
    expect(store.mirrorReport('session-a', '   ')).toBe(0);
    expect(store.mirrorReport('', 'no sender')).toBe(0);
    expect(store.mirrorReport('session-a', 'x'.repeat(MAX_ROOM_MESSAGE_BYTES + 1))).toBe(0);
    expect(changes).toEqual([]);
  });

  it('pins the kind guard to the five documented kinds', () => {
    expect(isRoomMessageKind('result')).toBe(true);
    expect(isRoomMessageKind('chat')).toBe(false);
    expect(isRoomMessageKind(undefined)).toBe(false);
  });
});

describe('RoomStore waits', () => {
  let store: RoomStore;
  let room: Room;

  beforeEach(() => {
    clock = 1_700_000_000_000;
    store = makeStore();
    room = createRoom(store);
  });

  it('resolves with a message posted after the wait began', async () => {
    const waiting = store.waitForMessages(room.id, { timeoutMs: 1_000 })!;
    post(store, room.id, 'wake');
    const result = await waiting;
    expect(result.timedOut).toBe(false);
    expect(result.messages.map((m) => m.text)).toEqual(['wake']);
  });

  it('resolves immediately after a since id that already has newer messages', async () => {
    const first = post(store, room.id, 'one').message;
    post(store, room.id, 'two');
    const result = await store.waitForMessages(room.id, { afterId: first.id, timeoutMs: 1_000 })!;
    expect(result.immediate).toBe(true);
    expect(result.messages.map((m) => m.text)).toEqual(['two']);
  });

  it('times out with no messages', async () => {
    const result = await store.waitForMessages(room.id, { timeoutMs: 20 })!;
    expect(result).toMatchObject({ timedOut: true, aborted: false });
    expect(result.messages).toEqual([]);
  });

  it('settles as aborted when the client hangs up', async () => {
    const controller = new AbortController();
    const waiting = store.waitForMessages(room.id, { timeoutMs: 1_000, abortSignal: controller.signal })!;
    controller.abort();
    await expect(waiting).resolves.toMatchObject({ aborted: true, timedOut: false, messages: [] });
  });

  it('waits from now when a since id is no longer in the bounded log', async () => {
    for (let i = 0; i < MAX_ROOM_MESSAGES; i++) post(store, room.id, `old ${i}`);
    const waiting = store.waitForMessages(room.id, { afterId: 'dropped-id', timeoutMs: 1_000 })!;
    post(store, room.id, 'new');
    const result = await waiting;
    expect(result.messages.map((m) => m.text)).toEqual(['new']);
  });

  it('returns undefined for an unknown room rather than parking', () => {
    expect(store.waitForMessages('missing', { timeoutMs: 10 })).toBeUndefined();
  });
});

describe('RoomStore setTaskId', () => {
  let store: RoomStore;

  beforeEach(() => {
    clock = 1_700_000_000_000;
    store = makeStore();
  });

  it('links, replaces and clears a task without touching the message log', () => {
    const room = createRoom(store);
    const messages = store.get(room.id)!.messages.length;

    const linked = store.setTaskId(room.id, ' tsk_0123456789abcdef ');
    expect(linked).toMatchObject({ ok: true, room: { taskId: 'tsk_0123456789abcdef' } });
    expect(linked.ok && linked.room.updatedAt).toBeGreaterThan(room.updatedAt);
    expect(store.get(room.id)?.taskId).toBe('tsk_0123456789abcdef');
    expect(store.get(room.id)?.messages).toHaveLength(messages);

    const relinked = store.setTaskId(room.id, 'tsk_fedcba9876543210');
    expect(relinked).toMatchObject({ ok: true, room: { taskId: 'tsk_fedcba9876543210' } });

    const cleared = store.setTaskId(room.id, null);
    expect(cleared.ok).toBe(true);
    expect(store.get(room.id)?.taskId).toBeUndefined();
    expect(store.get(room.id)?.messages).toHaveLength(messages);
  });

  it('refuses an unknown room and an oversized task id', () => {
    expect(store.setTaskId('missing', 'tsk_0123456789abcdef')).toEqual({ ok: false, reason: 'not-found' });

    const room = createRoom(store);
    expect(store.setTaskId(room.id, 'x'.repeat(101))).toEqual({ ok: false, reason: 'task-too-long' });
    expect(store.get(room.id)?.taskId).toBe('task-1');
  });

  it('round-trips the link in a snapshot and drops a malformed taskId on restore', () => {
    const room = createRoom(store);
    store.setTaskId(room.id, 'tsk_0123456789abcdef');

    const restored = makeStore();
    expect(restored.restore(store.snapshot())).toBe(1);
    expect(restored.get(room.id)?.taskId).toBe('tsk_0123456789abcdef');

    const malformed = makeStore();
    expect(
      malformed.restore({
        version: 1,
        rooms: [
          {
            id: 'room-1',
            name: 'Bad link',
            taskId: 42,
            memberSessionIds: [],
            createdAt: 1,
            updatedAt: 2,
            messages: [],
          },
        ],
      })
    ).toBe(0);
  });
});

describe('RoomStore snapshot/restore', () => {
  beforeEach(() => {
    clock = 1_700_000_000_000;
  });

  it('round-trips rooms and messages, and restores copies', () => {
    const store = makeStore();
    const room = createRoom(store);
    post(store, room.id, 'one');
    post(store, room.id, 'two');

    const snapshot = store.snapshot();
    const restored = makeStore();
    expect(restored.restore(snapshot)).toBe(1);
    expect(restored.get(room.id)?.messages.map((m) => m.text)).toEqual(['one', 'two']);

    // Mutation after restore does not reach the snapshot.
    restored.get(room.id)!.messages[0].text = 'changed';
    expect(snapshot.rooms[0].messages[0].text).toBe('one');
  });

  it('skips a wrong version, malformed rooms and malformed messages without throwing', () => {
    const store = makeStore();
    expect(store.restore({ version: 2, rooms: [] })).toBe(0);
    expect(store.restore(null)).toBe(0);

    const restored = store.restore({
      version: 1,
      rooms: [
        {
          id: 'room-1',
          name: 'Kept',
          memberSessionIds: ['a'],
          createdAt: 1,
          updatedAt: 2,
          messages: [
            { id: 'm1', roomId: 'room-1', from: 'a', kind: 'note', text: 'ok', createdAt: 3 },
            { id: 'm2', roomId: 'wrong', from: 'a', kind: 'note', text: 'skip me', createdAt: 4 },
            { id: 'm3', roomId: 'room-1', from: 'a', kind: 'nope', text: 'skip me too', createdAt: 5 },
            { id: 'm4', roomId: 'room-1', from: 'a', kind: 'note', text: '', createdAt: 6 },
          ],
        },
        { id: 'broken' },
      ],
    });
    expect(restored).toBe(1);
    expect(store.get('room-1')?.messages.map((m) => m.text)).toEqual(['ok']);
    expect(store.get('broken')).toBeUndefined();
  });
});

describe('digest and assignment text', () => {
  const room: Pick<Room, 'id' | 'name'> = { id: '01234567-89ab-4cde-8fab-0123456789ab', name: 'Alpha' };

  function message(index: number, text = `message ${index}`): RoomMessage {
    return {
      id: `id-${index}`,
      roomId: room.id,
      from: index % 2 === 0 ? 'session-a' : 'human:joe',
      kind: 'note',
      text,
      createdAt: 1_700_000_000_000 + index,
    };
  }

  it('is bounded to 20 newest messages, newest first, with from/kind/text', () => {
    const messages = Array.from({ length: 25 }, (_, i) => message(i));
    const digest = buildRoomDigest(room, messages);
    expect(digest).toContain('newest first');
    expect(digest).toContain('last 20 of 25');
    expect(digest).toContain('message 24');
    expect(digest).toContain('[note]');
    expect(digest).toContain('human:joe');
    expect(digest).not.toContain('message 4');
    expect(digest.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(ROOM_DIGEST_MAX_MESSAGES);
    const firstLine = digest.split('\n')[1];
    expect(firstLine).toContain('message 24');
  });

  it('stays within 4 KiB and says when older messages were cut', () => {
    const messages = Array.from({ length: 20 }, (_, i) => message(i, `${i}: ${'x'.repeat(1_000)}`));
    const digest = buildRoomDigest(room, messages);
    expect(Buffer.byteLength(digest, 'utf8')).toBeLessThanOrEqual(ROOM_DIGEST_MAX_BYTES);
    expect(digest).toContain('older messages truncated');
    expect(digest).toContain('19:');
  });

  it('collapses line breaks so every message contributes one line', () => {
    const digest = buildRoomDigest(room, [message(1, 'first line\nsecond line\tthird')]);
    expect(digest).toContain('first line second line third');
    expect(digest.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(1);
  });

  it('handles an empty room', () => {
    expect(buildRoomDigest(room, [])).toContain('(no messages yet)');
  });

  it('builds a brief with the digest and refuses non-one-line assignment text', () => {
    const digest = buildRoomDigest(room, [message(1)]);
    const brief = buildAssignmentBrief(digest, 'fix the failing test');
    expect(brief).toContain('[room] Alpha');
    expect(brief).toContain('Assignment: fix the failing test');

    expect(assignmentTextRefusal('')).toMatch(/must not be empty/);
    expect(assignmentTextRefusal('line\nbreak')).toMatch(/one printable line/);
    expect(assignmentTextRefusal('tab\there')).toMatch(/one printable line/);
    expect(assignmentTextRefusal('x'.repeat(2_049))).toMatch(/larger than 2048 bytes/);
    expect(assignmentTextRefusal('fix the failing test')).toBeUndefined();

    const prompt = buildAssignmentPrompt('Alpha', 'fix the failing test');
    expect(prompt).toContain('Room "Alpha" assignment: fix the failing test');
    expect(prompt).toContain('codeman agent inbox');
    expect(prompt).not.toContain('\n');
  });
});

describe('Markdown export', () => {
  it('includes the roster with state, the dialogue and system events', () => {
    const room: Room = {
      id: 'room-1',
      name: 'Alpha | Beta',
      taskId: 'task-7',
      memberSessionIds: ['session-a', 'gone-session'],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_010_000,
    };
    const messages: RoomMessage[] = [
      {
        id: 'm1',
        roomId: 'room-1',
        from: 'human:joe',
        kind: 'status',
        text: 'Room created with 2 member(s).',
        createdAt: 1_700_000_000_000,
      },
      {
        id: 'm2',
        roomId: 'room-1',
        from: 'session-a',
        kind: 'result',
        text: 'Tests pass.',
        createdAt: 1_700_000_010_000,
      },
    ];
    const markdown = buildRoomExportMarkdown(room, messages, [
      { id: 'session-a', name: 'worker', mode: 'claude', status: 'idle', alive: true },
      { id: 'gone-session', alive: false },
    ]);

    expect(markdown).toContain('# Alpha \\| Beta');
    expect(markdown).toContain('## Roster');
    expect(markdown).toContain('| `session-a` | worker | claude | idle | yes |');
    expect(markdown).toContain('| `gone-session` | — | — | — | no |');
    expect(markdown).toContain('## Messages');
    expect(markdown).toContain('Tests pass.');
    expect(markdown).toContain('## System events');
    expect(markdown).toContain('Room created with 2 member(s).');
  });
});
