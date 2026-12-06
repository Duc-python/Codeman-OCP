/**
 * @fileoverview Persistent store for workspace Tasks (`<data dir>/tasks.json`).
 *
 * A task list is small and read-mostly, so the store keeps the whole map in memory and writes
 * the file atomically (tmp + rename, 0600) on every real change. A missing, unreadable or
 * corrupt file is an empty store: a bad task file must never fail a boot. Test servers pass
 * `testMode: true` and stay in memory, like the other per-server stores.
 *
 * The status state machine is driven from session events (`noteSessionEvent`): a start/resume
 * is `working`, a completed turn is `review`, a dialog is `blocked`. `done` is never set here;
 * a human PATCH or a merged PR is the gate.
 *
 * @module task-store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { dataPath } from './config/instance.js';
import {
  MAX_TASK_CHECKS,
  MAX_TASK_DEFINITION_LENGTH,
  MAX_TASK_GOAL_LENGTH,
  MAX_TASK_TITLE_LENGTH,
  TASK_STATUS_ORDER,
  canTransitionTaskStatus,
  cloneTask,
  isTaskStatus,
  newTaskId,
  normalizeSessionIds,
  normalizeTaskCheck,
  normalizeTaskChecks,
  taskDefinitionOfDoneError,
  taskGoalError,
  taskStatusError,
  taskTitleError,
  taskTransitionError,
  type Task,
  type TaskCheck,
  type TaskStatus,
} from './tasks.js';

/** A task list bigger than this is pruned (archived first, then oldest). */
export const MAX_TASKS = 1_000;

/** Session signals the task state machine understands. */
export type TaskSessionEvent = 'working' | 'turn-complete' | 'blocked' | 'exit';

/** Bad task input; routes render it as a 400. */
export class TaskValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskValidationError';
  }
}

export interface CreateTaskInput {
  title: string;
  goal: string;
  owner?: string;
  caseName: string;
  repoRoot: string;
  baseBranch?: string;
  branch?: string;
  worktreePath?: string;
  cli?: string;
  model?: string;
  definitionOfDone?: string;
  status?: TaskStatus;
  checks?: TaskCheck[];
}

export interface TaskPatch {
  title?: string;
  goal?: string;
  status?: TaskStatus;
  definitionOfDone?: string;
}

export interface TaskListFilter {
  status?: TaskStatus;
  caseName?: string;
}

export interface TaskStoreOptions {
  /** Override for tests; defaults to `<data dir>/tasks.json`. */
  filePath?: string;
  /** Keep everything in memory (route tests, bare WebServers). */
  testMode?: boolean;
  /** Called with a copy after every real change; the server uses it for SSE. */
  onChange?: (task: Task) => void;
}

interface PersistedTasks {
  version: 1;
  tasks: Task[];
}

const STATUS_RANK = new Map<TaskStatus, number>(TASK_STATUS_ORDER.map((status, index) => [status, index]));

const finite = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const stringOr = (value: unknown, fallback: string): string => (typeof value === 'string' ? value : fallback);

/** Clamp a stored string instead of dropping the whole task for one overlong field. */
const clamp = (value: string, max: number): string => (value.length <= max ? value : value.slice(0, max));

/** Turn one parsed JSON row into a bounded Task, or null when it is not a task record. */
function normalizeStoredTask(raw: unknown): Task | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const id = value.id;
  if (typeof id !== 'string' || !/^tsk_[0-9a-f]{16}$/.test(id)) return null;
  if (typeof value.title !== 'string' || typeof value.goal !== 'string') return null;
  if (!isTaskStatus(value.status)) return null;
  if (typeof value.caseName !== 'string' || typeof value.repoRoot !== 'string') return null;

  const now = Date.now();
  const createdAt = finite(value.createdAt, now);
  const updatedAt = finite(value.updatedAt, createdAt);
  let checks: TaskCheck[] = [];
  if (Array.isArray(value.checks)) {
    for (const rawCheck of value.checks) {
      try {
        checks.push(normalizeTaskCheck(rawCheck as TaskCheck));
      } catch {
        /* drop one bad check, keep the rest */
      }
    }
    checks = checks.slice(-MAX_TASK_CHECKS);
  }
  const status = value.status;
  return {
    id,
    title: clamp(value.title, MAX_TASK_TITLE_LENGTH),
    goal: clamp(value.goal, MAX_TASK_GOAL_LENGTH),
    ...(typeof value.owner === 'string' && value.owner ? { owner: value.owner } : {}),
    caseName: value.caseName,
    repoRoot: value.repoRoot,
    baseBranch: stringOr(value.baseBranch, 'HEAD'),
    branch: stringOr(value.branch, ''),
    worktreePath: stringOr(value.worktreePath, ''),
    sessionIds: normalizeSessionIds(value.sessionIds as string[] | undefined),
    status,
    ...(typeof value.cli === 'string' && value.cli ? { cli: value.cli } : {}),
    ...(typeof value.model === 'string' && value.model ? { model: value.model } : {}),
    ...(typeof value.prUrl === 'string' && value.prUrl ? { prUrl: value.prUrl } : {}),
    ...(typeof value.prNumber === 'number' && Number.isInteger(value.prNumber) ? { prNumber: value.prNumber } : {}),
    checks,
    ...(typeof value.definitionOfDone === 'string' && value.definitionOfDone
      ? { definitionOfDone: clamp(value.definitionOfDone, MAX_TASK_DEFINITION_LENGTH) }
      : {}),
    createdAt,
    updatedAt,
    ...(status === 'archived' ? { archivedAt: finite(value.archivedAt, updatedAt) } : {}),
  };
}

/** Drop the least valuable tasks when the list is over the cap. */
function pruneTasks(tasks: Map<string, Task>): number {
  let dropped = 0;
  while (tasks.size > MAX_TASKS) {
    let victim: Task | undefined;
    for (const task of tasks.values()) {
      if (!victim) {
        victim = task;
        continue;
      }
      const victimArchived = victim.status === 'archived' ? 0 : 1;
      const taskArchived = task.status === 'archived' ? 0 : 1;
      if (taskArchived < victimArchived || (taskArchived === victimArchived && task.updatedAt < victim.updatedAt)) {
        victim = task;
      }
    }
    if (!victim) break;
    tasks.delete(victim.id);
    dropped++;
  }
  return dropped;
}

export class TaskStore {
  private readonly tasks = new Map<string, Task>();
  private readonly filePath: string;
  private readonly testMode: boolean;
  private readonly onChange: ((task: Task) => void) | undefined;

  constructor(options: TaskStoreOptions = {}) {
    this.filePath = options.filePath ?? dataPath('tasks.json');
    this.testMode = options.testMode ?? false;
    this.onChange = options.onChange;
    if (!this.testMode) this.load();
  }

  // ─── Reads ───────────────────────────────────────────────────────────────

  /** All tasks matching the filter, most actionable first, newest first within a status. */
  list(filter: TaskListFilter = {}): Task[] {
    const out: Task[] = [];
    const order = new Map<string, number>();
    let index = 0;
    for (const task of this.tasks.values()) {
      order.set(task.id, index++);
      if (filter.status && task.status !== filter.status) continue;
      if (filter.caseName && task.caseName !== filter.caseName) continue;
      out.push(cloneTask(task));
    }
    out.sort((a, b) => {
      const rank = (STATUS_RANK.get(a.status) ?? 99) - (STATUS_RANK.get(b.status) ?? 99);
      if (rank !== 0) return rank;
      // Timestamps collide for tasks created in one millisecond; insertion order is the
      // stable tie-breaker, newest first.
      return b.updatedAt - a.updatedAt || (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0);
    });
    return out;
  }

  get(id: string): Task | null {
    const task = this.tasks.get(id);
    return task ? cloneTask(task) : null;
  }

  /** The task whose session history contains `sessionId`, or null. */
  findBySessionId(sessionId: string): Task | null {
    for (const task of this.tasks.values()) {
      if (task.sessionIds.includes(sessionId)) return cloneTask(task);
    }
    return null;
  }

  get size(): number {
    return this.tasks.size;
  }

  // ─── Writes ──────────────────────────────────────────────────────────────

  create(input: CreateTaskInput): Task {
    const titleError = taskTitleError(input.title);
    if (titleError) throw new TaskValidationError(titleError);
    const goalError = taskGoalError(input.goal);
    if (goalError) throw new TaskValidationError(goalError);
    const dodError = taskDefinitionOfDoneError(input.definitionOfDone);
    if (dodError) throw new TaskValidationError(dodError);
    if (input.status !== undefined) {
      const statusError = taskStatusError(input.status);
      if (statusError) throw new TaskValidationError(statusError);
    }
    if (this.tasks.size >= MAX_TASKS) {
      // Make room before inserting, so the cap is a hard bound even for backlog tasks.
      pruneTasks(this.tasks);
      if (this.tasks.size >= MAX_TASKS) {
        let oldest: Task | undefined;
        for (const task of this.tasks.values()) {
          if (!oldest || task.updatedAt < oldest.updatedAt) oldest = task;
        }
        if (oldest) this.tasks.delete(oldest.id);
      }
    }

    const now = Date.now();
    const status = input.status ?? 'backlog';
    const task: Task = {
      id: newTaskId(),
      title: input.title.trim(),
      goal: input.goal.trim(),
      ...(input.owner ? { owner: input.owner } : {}),
      caseName: input.caseName,
      repoRoot: input.repoRoot,
      baseBranch: input.baseBranch || 'HEAD',
      branch: input.branch ?? '',
      worktreePath: input.worktreePath ?? '',
      sessionIds: [],
      status,
      ...(input.cli ? { cli: input.cli } : {}),
      ...(input.model ? { model: input.model } : {}),
      checks: input.checks ? normalizeTaskChecks(input.checks) : [],
      ...(input.definitionOfDone ? { definitionOfDone: input.definitionOfDone } : {}),
      createdAt: now,
      updatedAt: now,
      ...(status === 'archived' ? { archivedAt: now } : {}),
    };
    this.tasks.set(task.id, task);
    this.persist();
    this.changed(task);
    return cloneTask(task);
  }

  /**
   * Apply a human PATCH. Illegal status transitions throw; `archived` is only reachable through
   * `archive()` (which removes the worktree first).
   */
  update(id: string, patch: TaskPatch): Task | null {
    const task = this.tasks.get(id);
    if (!task) return null;
    if (patch.title !== undefined) {
      const error = taskTitleError(patch.title);
      if (error) throw new TaskValidationError(error);
    }
    if (patch.goal !== undefined) {
      const error = taskGoalError(patch.goal);
      if (error) throw new TaskValidationError(error);
    }
    if (patch.definitionOfDone !== undefined) {
      const error = taskDefinitionOfDoneError(patch.definitionOfDone);
      if (error) throw new TaskValidationError(error);
    }
    if (patch.status !== undefined) {
      const error = taskStatusError(patch.status);
      if (error) throw new TaskValidationError(error);
      if (patch.status === 'archived' && task.status !== 'archived') {
        throw new TaskValidationError('Use POST /api/tasks/:id/archive to archive a task and remove its worktree.');
      }
      const transition = taskTransitionError(task.status, patch.status);
      if (transition) throw new TaskValidationError(transition);
    }

    if (patch.title !== undefined) task.title = patch.title.trim();
    if (patch.goal !== undefined) task.goal = patch.goal.trim();
    if (patch.definitionOfDone !== undefined) {
      if (patch.definitionOfDone.length > 0) task.definitionOfDone = patch.definitionOfDone;
      else delete task.definitionOfDone;
    }
    if (patch.status !== undefined) task.status = patch.status;
    task.updatedAt = Date.now();
    this.persist();
    this.changed(task);
    return cloneTask(task);
  }

  /** Set the worktree fields after a successful create. */
  setWorktree(id: string, worktree: { branch: string; worktreePath: string }): Task | null {
    const task = this.tasks.get(id);
    if (!task) return null;
    task.branch = worktree.branch;
    task.worktreePath = worktree.worktreePath;
    task.updatedAt = Date.now();
    this.persist();
    this.changed(task);
    return cloneTask(task);
  }

  /** Record a new agent session; the last id is the active one. */
  addSession(id: string, sessionId: string): Task | null {
    const task = this.tasks.get(id);
    if (!task || !sessionId) return null;
    task.sessionIds = normalizeSessionIds([...task.sessionIds, sessionId]);
    task.updatedAt = Date.now();
    this.persist();
    this.changed(task);
    return cloneTask(task);
  }

  /** Record a session and move a not-yet-working task to `working`. */
  startSession(id: string, sessionId: string): Task | null {
    const task = this.tasks.get(id);
    if (!task) return null;
    if (task.status === 'archived') throw new TaskValidationError('An archived task cannot be started.');
    if (task.status === 'done') throw new TaskValidationError('A done task cannot be started; create a new task.');
    task.sessionIds = normalizeSessionIds([...task.sessionIds, sessionId]);
    if (canTransitionTaskStatus(task.status, 'working')) task.status = 'working';
    task.updatedAt = Date.now();
    this.persist();
    this.changed(task);
    return cloneTask(task);
  }

  /** Persist a new check list (W7.2's checks runner); bounded like the model. */
  setChecks(id: string, checks: readonly TaskCheck[]): Task | null {
    const task = this.tasks.get(id);
    if (!task) return null;
    task.checks = checks.slice(-MAX_TASK_CHECKS).map(normalizeTaskCheck);
    task.updatedAt = Date.now();
    this.persist();
    this.changed(task);
    return cloneTask(task);
  }

  /** Archive the record itself. The route removes the worktree first. */
  archive(id: string): Task | null {
    const task = this.tasks.get(id);
    if (!task) return null;
    if (task.status === 'archived') return cloneTask(task);
    task.status = 'archived';
    task.archivedAt = Date.now();
    task.updatedAt = task.archivedAt;
    this.persist();
    this.changed(task);
    return cloneTask(task);
  }

  /**
   * Drive the status machine from a session signal. Unknown sessions and terminal tasks are
   * ignored; `done` is never auto-set. A keep-alive turn is filtered by the caller.
   */
  noteSessionEvent(sessionId: string, event: TaskSessionEvent): Task | null {
    let task: Task | undefined;
    for (const candidate of this.tasks.values()) {
      if (candidate.sessionIds.includes(sessionId)) {
        task = candidate;
        break;
      }
    }
    if (!task || task.status === 'archived' || task.status === 'done') return null;

    let next: TaskStatus | null = null;
    switch (event) {
      case 'working':
        if (task.status === 'review' || task.status === 'blocked') next = 'working';
        break;
      case 'turn-complete':
        if (task.status === 'working') next = 'review';
        break;
      case 'blocked':
        if (task.status === 'working' || task.status === 'review') next = 'blocked';
        break;
      case 'exit':
        break;
    }
    if (!next || next === task.status) return null;
    task.status = next;
    task.updatedAt = Date.now();
    this.persist();
    this.changed(task);
    return cloneTask(task);
  }

  // ─── Persistence ─────────────────────────────────────────────────────────

  private load(): void {
    const path = this.filePath;
    if (!existsSync(path)) return;
    let rawTasks: unknown[];
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
      if (Array.isArray(parsed)) {
        rawTasks = parsed;
      } else if (
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        Array.isArray((parsed as { tasks?: unknown }).tasks)
      ) {
        const version = (parsed as { version?: unknown }).version;
        if (version !== undefined && version !== 1) {
          console.warn(`[Tasks] Ignoring ${path}: unsupported version ${String(version)}`);
          return;
        }
        rawTasks = (parsed as { tasks: unknown[] }).tasks;
      } else {
        console.warn(`[Tasks] Ignoring ${path}: not a task list`);
        return;
      }
    } catch (err) {
      console.warn(`[Tasks] Failed to load ${path}, starting empty:`, err);
      return;
    }

    let dropped = 0;
    for (const raw of rawTasks) {
      const task = normalizeStoredTask(raw);
      if (!task) {
        dropped++;
        continue;
      }
      this.tasks.set(task.id, task);
    }
    const pruned = pruneTasks(this.tasks);
    if (dropped > 0 || pruned > 0) {
      console.warn(
        `[Tasks] Loaded ${this.tasks.size} tasks from ${path} (${dropped} invalid, ${pruned} over cap dropped)`
      );
    }
  }

  private persist(): void {
    if (this.testMode) return;
    const path = this.filePath;
    const tmpPath = `${path}.tmp`;
    const payload: PersistedTasks = { version: 1, tasks: [...this.tasks.values()] };
    try {
      mkdirSync(dirname(path), { recursive: true });
      // 0600 like the other agent state. `mode` applies only when the file is created, and the
      // rename makes every write a fresh file, so the final file is always 0600.
      rmSync(tmpPath, { force: true });
      writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
      renameSync(tmpPath, path);
    } catch (err) {
      console.warn(`[Tasks] Failed to persist ${path}:`, err);
    }
  }

  private changed(task: Task): void {
    if (!this.onChange) return;
    try {
      this.onChange(cloneTask(task));
    } catch (err) {
      console.warn('[Tasks] onChange handler failed:', err);
    }
  }
}
