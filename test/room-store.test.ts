/**
 * @fileoverview Durable Control Room snapshot (`src/room-store.ts`): atomic 0600
 * writes, debounce/flush, best-effort load, and test-mode isolation (no load, no
 * write, never delete a real file).
 */

import { mkdtempSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RoomStore } from '../src/rooms.js';
import { RoomPersistence } from '../src/room-store.js';

let dir: string;
let file: string;
let clock: number;
const now = () => ++clock;

function storeWithPersistence(debounceMs = 5): { store: RoomStore; persistence: RoomPersistence } {
  const store = new RoomStore(now);
  const persistence = new RoomPersistence(store, () => file, debounceMs);
  return { store, persistence };
}

async function settle(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe('RoomPersistence', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codeman-rooms-'));
    file = join(dir, 'rooms.json');
    clock = 1_700_000_000_000;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads a missing or corrupt file as an empty store', () => {
    const { persistence } = storeWithPersistence();
    expect(persistence.load(true)).toBe(0);

    writeFileSync(file, '{not json');
    const second = storeWithPersistence();
    expect(second.persistence.load(true)).toBe(0);
    expect(second.store.list()).toEqual([]);
  });

  it('writes atomically with mode 0600 and restores after a restart', async () => {
    const { store, persistence } = storeWithPersistence();
    persistence.load(true);
    const created = store.create({ name: 'Durable', memberSessionIds: ['session-a'] });
    if (!created.ok) throw new Error(created.reason);
    store.post(created.room.id, { from: 'session-a', kind: 'result', text: 'survives' });

    await settle();
    persistence.flush();
    expect(existsSync(file)).toBe(true);
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    const raw = JSON.parse(readFileSync(file, 'utf-8')) as { version: number; rooms: unknown[] };
    expect(raw.version).toBe(1);
    expect(raw.rooms).toHaveLength(1);

    const restarted = storeWithPersistence();
    expect(restarted.persistence.load(true)).toBe(1);
    expect(restarted.store.get(created.room.id)?.messages.map((message) => message.text)).toEqual(['survives']);
  });

  it('persists a late task link and its clear', async () => {
    const { store, persistence } = storeWithPersistence(5);
    persistence.load(true);
    const created = store.create({ name: 'Linked later' });
    if (!created.ok) throw new Error(created.reason);
    store.setTaskId(created.room.id, 'tsk_0123456789abcdef');
    await settle();
    persistence.flush();

    const restarted = storeWithPersistence();
    expect(restarted.persistence.load(true)).toBe(1);
    expect(restarted.store.get(created.room.id)?.taskId).toBe('tsk_0123456789abcdef');
    expect(statSync(file).mode & 0o777).toBe(0o600);

    restarted.store.setTaskId(created.room.id, null);
    await settle();
    restarted.persistence.flush();
    const again = storeWithPersistence();
    expect(again.persistence.load(true)).toBe(1);
    expect(again.store.get(created.room.id)?.taskId).toBeUndefined();
  });

  it('keeps a valid link and drops a room with a malformed one on load', () => {
    const base = { memberSessionIds: [], createdAt: 1, updatedAt: 2, messages: [] };
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        rooms: [
          { ...base, id: 'room-ok', name: 'Keeps', taskId: 'tsk_0123456789abcdef' },
          { ...base, id: 'room-bad', name: 'Drops', taskId: 42 },
          { ...base, id: 'room-long', name: 'Too long', taskId: 'x'.repeat(101) },
        ],
      })
    );
    const { store, persistence } = storeWithPersistence();
    expect(persistence.load(true)).toBe(1);
    expect(store.get('room-ok')?.taskId).toBe('tsk_0123456789abcdef');
    expect(store.get('room-bad')).toBeUndefined();
    expect(store.get('room-long')).toBeUndefined();
  });

  it('does not load, write or delete anything in test mode', async () => {
    writeFileSync(file, JSON.stringify({ version: 1, rooms: [] }));
    const before = readFileSync(file, 'utf-8');

    const { store, persistence } = storeWithPersistence();
    expect(persistence.load(false)).toBe(0);
    expect(persistence.isEnabled).toBe(false);
    const created = store.create({ name: 'Memory only' });
    expect(created.ok).toBe(true);
    await settle();
    persistence.flush();

    expect(readFileSync(file, 'utf-8')).toBe(before);
    expect(store.list()).toHaveLength(1);
  });

  it('debounces a burst of posts into one final snapshot', async () => {
    const { store, persistence } = storeWithPersistence(10);
    persistence.load(true);
    const created = store.create({ name: 'Burst' });
    if (!created.ok) throw new Error(created.reason);
    for (let i = 0; i < 5; i++) store.post(created.room.id, { from: 'a', kind: 'note', text: `m${i}` });
    await settle(100);
    expect(existsSync(file)).toBe(true);
    const raw = JSON.parse(readFileSync(file, 'utf-8')) as { rooms: Array<{ messages: unknown[] }> };
    expect(raw.rooms[0].messages).toHaveLength(5);
  });

  it('detaches on dispose', async () => {
    const { store, persistence } = storeWithPersistence(5);
    persistence.load(true);
    persistence.dispose();
    const created = store.create({ name: 'Detached' });
    expect(created.ok).toBe(true);
    await settle(20);
    persistence.flush();
    expect(existsSync(file)).toBe(false);
  });
});
