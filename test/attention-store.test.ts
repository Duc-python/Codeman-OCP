/** @fileoverview Attention feed store + persistence (src/web/attention.ts). */

import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AttentionStore,
  ATTENTION_RETENTION_MS,
  MAX_ATTENTION_ITEMS,
  sanitizeAttentionText,
} from '../src/web/attention.js';
import { AttentionPersistence } from '../src/web/attention-persistence.js';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'codeman-attention-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop() as string, { recursive: true, force: true });
});

describe('sanitizeAttentionText', () => {
  it('drops control characters and bidi overrides and collapses whitespace', () => {
    expect(sanitizeAttentionText('  hello\u0000\u202e world\n\tagain  ', 80)).toBe('hello world again');
  });

  it('caps by code points without splitting an emoji', () => {
    const out = sanitizeAttentionText('a😀b😀c', 4);
    expect(Array.from(out)).toHaveLength(4);
    expect(out.endsWith('…')).toBe(true);
  });

  it('returns an empty string for non-strings', () => {
    expect(sanitizeAttentionText(null, 10)).toBe('');
    expect(sanitizeAttentionText(42, 10)).toBe('');
  });
});

describe('AttentionStore', () => {
  it('appends newest first and counts unread', () => {
    const store = new AttentionStore();
    const first = store.note({ kind: 'report', title: 'First report' }, 1000);
    const second = store.note({ kind: 'error', title: 'Second error' }, 2000);
    expect(first?.id).not.toBe(second?.id);

    const listed = store.list({ now: 3000 });
    expect(listed.items.map((i) => i.title)).toEqual(['Second error', 'First report']);
    expect(listed.unread).toBe(2);
  });

  it('rejects an unknown kind or an empty title', () => {
    const store = new AttentionStore();
    expect(store.note({ kind: 'nope' as never, title: 'x' })).toBeNull();
    expect(store.note({ kind: 'report', title: '   ' })).toBeNull();
    expect(store.size()).toBe(0);
  });

  it('coalesces a deduped producer until the item is read or the window passes', () => {
    const store = new AttentionStore();
    const input = { kind: 'error' as const, title: 'Session error', dedupeKey: 'error:s1', dedupeMs: 60_000 };
    const first = store.note(input, 1000);
    const twin = store.note(input, 30_000);
    expect(twin?.id).toBe(first?.id);
    expect(store.size()).toBe(1);

    store.markRead(first!.id, 31_000);
    const afterRead = store.note(input, 32_000);
    expect(afterRead?.id).not.toBe(first?.id);
    expect(store.size()).toBe(2);

    const later = store.note(input, 200_000);
    expect(later?.id).not.toBe(afterRead?.id);
  });

  it('marks one item and all visible items read', () => {
    const store = new AttentionStore();
    const a = store.note({ kind: 'report', title: 'A' }, 1000)!;
    store.note({ kind: 'report', title: 'B' }, 2000);
    expect(store.markRead(a.id, 3000)?.readAt).toBe(3000);
    expect(store.list({ now: 3000 }).unread).toBe(1);
    expect(store.markAllRead(4000)).toBe(1);
    expect(store.list({ now: 4000 }).unread).toBe(0);
    expect(store.markRead('missing')).toBeNull();
  });

  it('filters by taskId and scopes every count to that task', () => {
    const store = new AttentionStore();
    const a1 = store.note({ kind: 'report', title: 'A first', taskId: 'tsk_a' }, 1000)!;
    const b1 = store.note({ kind: 'error', title: 'B first', taskId: 'tsk_b' }, 2000)!;
    store.note({ kind: 'question', title: 'A second', taskId: 'tsk_a' }, 3000);
    store.note({ kind: 'report', title: 'No task' }, 4000);
    store.snooze(a1.id, 60, 5000);

    // The default view hides the snoozed item but still counts it for this task only.
    const active = store.list({ taskId: 'tsk_a', now: 6000 });
    expect(active.items.map((i) => i.title)).toEqual(['A second']);
    expect(active).toMatchObject({ unread: 1, snoozed: 1, total: 2 });

    const history = store.list({ taskId: 'tsk_a', includeAll: true, now: 6000 });
    expect(history.items.map((i) => i.title)).toEqual(['A second', 'A first']);
    expect(history).toMatchObject({ unread: 1, snoozed: 1, total: 2 });

    const limited = store.list({ taskId: 'tsk_a', includeAll: true, limit: 1, now: 6000 });
    expect(limited.items.map((i) => i.title)).toEqual(['A second']);
    expect(limited.total).toBe(2);

    // An unknown task is an empty result, and the unfiltered feed is unchanged.
    expect(store.list({ taskId: 'tsk_missing', now: 6000 })).toMatchObject({
      items: [],
      unread: 0,
      snoozed: 0,
      total: 0,
    });
    expect(store.list({ now: 6000 }).total).toBe(4);
    expect(b1.taskId).toBe('tsk_b');
  });

  it('snoozes out of the default list but keeps it in the history', () => {
    const store = new AttentionStore();
    const item = store.note({ kind: 'question', title: 'Answer me' }, 1000)!;
    expect(store.snooze(item.id, 60, 2000)?.snoozedUntil).toBe(2000 + 60 * 60 * 1000);

    const active = store.list({ now: 3000 });
    expect(active.items).toHaveLength(0);
    expect(active.unread).toBe(0);
    expect(active.snoozed).toBe(1);

    const all = store.list({ includeAll: true, now: 3000 });
    expect(all.items).toHaveLength(1);
    expect(all.items[0].snoozedUntil).toBe(2000 + 60 * 60 * 1000);

    // Expired snooze is actionable again.
    expect(store.list({ now: 2000 + 61 * 60 * 1000 }).unread).toBe(1);
  });

  it('bounds the snooze and ignores unknown ids', () => {
    const store = new AttentionStore();
    const item = store.note({ kind: 'report', title: 'x' }, 1000)!;
    const until = store.snooze(item.id, 10 * 24 * 60, 2000)!.snoozedUntil!;
    expect(until - 2000).toBe(7 * 24 * 60 * 60 * 1000);
    expect(store.snooze('missing', 10)).toBeNull();
  });

  it('prunes the retention window and caps by evicting read items first', () => {
    const store = new AttentionStore();
    const now = 10 * ATTENTION_RETENTION_MS;
    store.note({ kind: 'report', title: 'old' }, now - ATTENTION_RETENTION_MS - 1);
    store.prune(now);
    expect(store.list({ includeAll: true, now }).items).toHaveLength(0);

    const read = store.note({ kind: 'report', title: 'read' }, now - 1000)!;
    store.markRead(read.id, now - 999);
    for (let i = 0; i < MAX_ATTENTION_ITEMS + 5; i++) {
      store.note({ kind: 'report', title: `item ${i}` }, now + i);
    }
    expect(store.size()).toBe(MAX_ATTENTION_ITEMS);
    expect(store.get(read.id)).toBeUndefined();
  });

  it('round-trips a snapshot and drops malformed/expired entries', () => {
    const store = new AttentionStore();
    store.note(
      {
        kind: 'approval',
        title: 'Permission requested',
        summary: 'alpha is waiting',
        sessionId: 's1',
        sessionName: 'alpha',
        owner: 'alice',
        deepLink: '#session=s1',
      },
      1000
    );
    const snapshot = store.snapshot();
    const restored = new AttentionStore();
    expect(restored.restore(snapshot, 2000)).toBe(1);
    expect(restored.list({ now: 2000 }).items[0]).toMatchObject({
      kind: 'approval',
      title: 'Permission requested',
      sessionId: 's1',
      owner: 'alice',
      deepLink: '#session=s1',
    });

    const dirtyNow = 10 * ATTENTION_RETENTION_MS;
    const dirty = {
      version: 1,
      items: [
        { id: 'good', kind: 'report', title: 'ok', createdAt: dirtyNow - 1000 },
        { id: 'bad-kind', kind: 'mystery', title: 'x', createdAt: dirtyNow - 1000 },
        { kind: 'report', title: 'no id', createdAt: dirtyNow - 1000 },
        { id: 'old', kind: 'report', title: 'old', createdAt: dirtyNow - ATTENTION_RETENTION_MS - 1 },
        'nonsense',
      ],
    };
    expect(restored.restore(dirty, dirtyNow)).toBe(1);
    expect(restored.list({ includeAll: true, now: dirtyNow }).items[0].id).toBe('good');
  });
});

describe('AttentionPersistence', () => {
  it('writes 0600 through a debounce and restores on load', async () => {
    const dir = tempDir();
    const file = join(dir, 'attention.json');
    const store = new AttentionStore();
    const persistence = new AttentionPersistence(store, () => file, 5);
    persistence.setEnabled(true);

    store.note({ kind: 'report', title: 'Persisted report' }, Date.now());
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(statSync(file).mode & 0o777).toBe(0o600);
    const parsed = JSON.parse(readFileSync(file, 'utf-8'));
    expect(parsed.version).toBe(1);
    expect(parsed.items[0].title).toBe('Persisted report');

    const restored = new AttentionStore();
    const second = new AttentionPersistence(restored, () => file, 5);
    second.setEnabled(true);
    expect(second.load()).toBe(1);
    expect(restored.list({ now: Date.now() }).items[0].title).toBe('Persisted report');
    second.dispose();
    persistence.dispose();
  });

  it('writes nothing while disabled', async () => {
    const dir = tempDir();
    const file = join(dir, 'attention.json');
    const store = new AttentionStore();
    const persistence = new AttentionPersistence(store, () => file, 5);
    store.note({ kind: 'report', title: 'Memory only' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(() => statSync(file)).toThrow();
    persistence.dispose();
  });

  it('a corrupt file is an empty feed, not a failed boot', () => {
    const dir = tempDir();
    const file = join(dir, 'attention.json');
    writeFileSync(file, 'not json', { mode: 0o600 });
    const store = new AttentionStore();
    const persistence = new AttentionPersistence(store, () => file, 5);
    persistence.setEnabled(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(persistence.load()).toBe(0);
    vi.restoreAllMocks();
    persistence.dispose();
  });
});
