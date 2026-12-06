/**
 * @fileoverview TaskStore persistence and the session-event status machine, against real files
 * in a throwaway directory (0600, atomic tmp+rename, corrupt/missing tolerance, cap).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_TASKS, TaskStore, TaskValidationError } from '../src/task-store.js';
import { MAX_TASK_CHECKS, MAX_TASK_CHECK_OUTPUT_BYTES, MAX_TASK_SESSIONS } from '../src/tasks.js';

const dirs: string[] = [];
const originalDataDir = process.env.CODEMAN_DATA_DIR;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'codeman-task-store-'));
  dirs.push(dir);
  return dir;
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    title: 'Fix checkout timeout',
    goal: 'Add a timeout and a regression test.',
    caseName: 'acme-web',
    repoRoot: '/tmp/acme-web',
    baseBranch: 'main',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  if (originalDataDir === undefined) delete process.env.CODEMAN_DATA_DIR;
  else process.env.CODEMAN_DATA_DIR = originalDataDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('TaskStore persistence', () => {
  it('writes tasks.json atomically, 0600, and reloads it', () => {
    const filePath = join(tempDir(), 'tasks.json');
    const store = new TaskStore({ filePath });
    const task = store.create(input());
    expect(task).toMatchObject({ title: 'Fix checkout timeout', status: 'backlog', branch: '', worktreePath: '' });
    expect(existsSync(filePath)).toBe(true);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(existsSync(`${filePath}.tmp`)).toBe(false);

    const raw = JSON.parse(readFileSync(filePath, 'utf-8'));
    expect(raw).toMatchObject({ version: 1, tasks: [{ id: task.id }] });

    const reloaded = new TaskStore({ filePath });
    expect(reloaded.get(task.id)).toMatchObject({ title: task.title, goal: task.goal, caseName: 'acme-web' });
  });

  it('honours CODEMAN_DATA_DIR for the default path', () => {
    const dir = tempDir();
    process.env.CODEMAN_DATA_DIR = dir;
    const store = new TaskStore();
    const task = store.create(input());
    expect(existsSync(join(dir, 'tasks.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'tasks.json'), 'utf-8')).tasks[0].id).toBe(task.id);
  });

  it('treats a missing or corrupt file as empty, with one warning', () => {
    const dir = tempDir();
    const missing = new TaskStore({ filePath: join(dir, 'missing.json') });
    expect(missing.list()).toEqual([]);

    const path = join(dir, 'tasks.json');
    writeFileSync(path, '{ this is not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const corrupt = new TaskStore({ filePath: path });
    expect(corrupt.list()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('Failed to load');

    writeFileSync(path, JSON.stringify({ version: 99, tasks: [] }));
    const unsupported = new TaskStore({ filePath: path });
    expect(unsupported.list()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('keeps valid rows and drops invalid ones', () => {
    const dir = tempDir();
    const path = join(dir, 'tasks.json');
    const store = new TaskStore({ filePath: join(dir, 'seed.json') });
    const good = store.create(input());
    const raw = JSON.parse(readFileSync(join(dir, 'seed.json'), 'utf-8'));
    raw.tasks.push({ id: 'not-a-task', title: 'bad' });
    raw.tasks.push({ ...raw.tasks[0], id: 'tsk_ffffffffffffffff', status: 'bogus' });
    writeFileSync(path, JSON.stringify(raw));

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loaded = new TaskStore({ filePath: path });
    expect(loaded.list()).toHaveLength(1);
    expect(loaded.get(good.id)).not.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('stays in memory in test mode', () => {
    const filePath = join(tempDir(), 'tasks.json');
    const store = new TaskStore({ filePath, testMode: true });
    const task = store.create(input());
    expect(store.get(task.id)).not.toBeNull();
    expect(existsSync(filePath)).toBe(false);
  });

  it('caps the task list, dropping archived/oldest first', () => {
    const store = new TaskStore({ testMode: true });
    const first = store.create(input({ title: 'first' }));
    store.archive(first.id);
    for (let index = 0; index < MAX_TASKS + 4; index++) {
      store.create(input({ title: `task ${index}` }));
    }
    expect(store.size).toBe(MAX_TASKS);
    expect(store.get(first.id)).toBeNull();
    expect(store.list()[0].title).toBe(`task ${MAX_TASKS + 3}`);
  });
});

describe('TaskStore writes', () => {
  it('updates title/goal/definition and rejects illegal transitions', () => {
    const store = new TaskStore({ testMode: true });
    const task = store.create(input());
    const updated = store.update(task.id, {
      title: 'New title',
      goal: 'New goal',
      definitionOfDone: 'pnpm test passes',
    });
    expect(updated).toMatchObject({ title: 'New title', goal: 'New goal', definitionOfDone: 'pnpm test passes' });

    expect(() => store.update(task.id, { status: 'done' })).toThrow(TaskValidationError);
    expect(() => store.update(task.id, { status: 'archived' })).toThrow(/archive/);
    expect(store.update(task.id, { status: 'working' })?.status).toBe('working');
    expect(store.update(task.id, { status: 'review' })?.status).toBe('review');
    expect(store.update(task.id, { status: 'done' })?.status).toBe('done');
  });

  it('archives the record with archivedAt', () => {
    const store = new TaskStore({ testMode: true });
    const task = store.create(input());
    const archived = store.archive(task.id);
    expect(archived?.status).toBe('archived');
    expect(archived?.archivedAt).toBeTypeOf('number');
    expect(store.archive(task.id)?.status).toBe('archived');
  });

  it('records sessions and drives working → review → blocked → working', () => {
    const store = new TaskStore({ testMode: true });
    const task = store.create(input());
    store.startSession(task.id, 's1');
    expect(store.get(task.id)?.status).toBe('working');

    expect(store.noteSessionEvent('s1', 'turn-complete')?.status).toBe('review');
    expect(store.noteSessionEvent('s1', 'blocked')?.status).toBe('blocked');
    expect(store.noteSessionEvent('s1', 'working')?.status).toBe('working');
    // Exit does not invent a status, and done is never auto-set.
    expect(store.noteSessionEvent('s1', 'exit')).toBeNull();
    expect(store.get(task.id)?.status).toBe('working');
    expect(store.noteSessionEvent('unknown', 'turn-complete')).toBeNull();
  });

  it('bounds session history and check output tails', () => {
    const store = new TaskStore({ testMode: true });
    const task = store.create(input());
    for (let index = 0; index < MAX_TASK_SESSIONS + 5; index++) store.addSession(task.id, `s${index}`);
    expect(store.get(task.id)?.sessionIds).toHaveLength(MAX_TASK_SESSIONS);
    expect(store.get(task.id)?.sessionIds[0]).toBe('s5');

    const checks = Array.from({ length: MAX_TASK_CHECKS + 3 }, (_, index) => ({
      name: `c${index}`,
      command: 'true',
      status: 'passed' as const,
      outputTail: 'x'.repeat(MAX_TASK_CHECK_OUTPUT_BYTES * 2),
    }));
    store.setChecks(task.id, checks);
    const stored = store.get(task.id)?.checks ?? [];
    expect(stored).toHaveLength(MAX_TASK_CHECKS);
    expect(Buffer.byteLength(stored[0].outputTail ?? '')).toBeLessThanOrEqual(MAX_TASK_CHECK_OUTPUT_BYTES);
  });

  it('notifies onChange with a copy', () => {
    const seen: string[] = [];
    const store = new TaskStore({ testMode: true, onChange: (task) => seen.push(task.status) });
    const task = store.create(input());
    store.startSession(task.id, 's1');
    store.noteSessionEvent('s1', 'turn-complete');
    expect(seen).toEqual(['backlog', 'working', 'review']);
  });
});
