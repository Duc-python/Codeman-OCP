/**
 * @fileoverview First-class workspace Task: a goal bound to a case, a git worktree/branch and
 * the agent sessions that work on it. Pure model + validation only; persistence and the
 * session/event state machine live in `task-store.ts`, HTTP in `web/routes/task-routes.ts`.
 *
 * The unit of work is the task, not a raw session: `backlog → working → review → done`, with
 * `blocked` for a prompt the agent is waiting on and `archived` once its worktree is gone.
 * Transitions are server-driven from session events, but a human may PATCH a legal one.
 *
 * @module tasks
 */

import { randomBytes } from 'node:crypto';

/** Where a task is in its life. `done` is a human/merged-PR decision, never an agent claim. */
export type TaskStatus = 'backlog' | 'working' | 'review' | 'blocked' | 'done' | 'archived';

/** One configured check (test/lint/build) and its bounded result. */
export interface TaskCheck {
  /** Short label, e.g. "test". */
  name: string;
  /** Exact command, no shell interpolation. */
  command: string;
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
  exitCode?: number;
  startedAt?: number;
  finishedAt?: number;
  /** Bounded tail of the command output (last {@link MAX_TASK_CHECK_OUTPUT_BYTES} bytes). */
  outputTail?: string;
}

/** A task as persisted in `<data dir>/tasks.json`. */
export interface Task {
  /** Stable id, `tsk_<16 hex>`. */
  id: string;
  title: string;
  /** The prompt/acceptance criteria the agent receives. */
  goal: string;
  /** Multi-user owner key; absent in single-user mode. */
  owner?: string;
  caseName: string;
  /** The case repository's real top level. */
  repoRoot: string;
  /** Start point for the task branch (`HEAD` until resolved by git). */
  baseBranch: string;
  /** `codeman/<slug>` once the worktree exists; empty for a backlog task. */
  branch: string;
  /** Absolute managed worktree path; empty for a backlog task. */
  worktreePath: string;
  /** Ordered agent sessions, oldest first; the last entry is the active one. */
  sessionIds: string[];
  status: TaskStatus;
  /** CLI the task was created with (`claude`, `codex`, ...); start uses it. */
  cli?: string;
  /** Optional model override stored for start. */
  model?: string;
  prUrl?: string;
  prNumber?: number;
  checks: TaskCheck[];
  definitionOfDone?: string;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
}

export const TASK_ID_PREFIX = 'tsk_';
export const TASK_ID_RE = /^tsk_[0-9a-f]{16}$/;
export const MAX_TASK_TITLE_LENGTH = 120;
export const MAX_TASK_GOAL_LENGTH = 8_000;
export const MAX_TASK_DEFINITION_LENGTH = 4_000;
export const MAX_TASK_SESSIONS = 20;
export const MAX_TASK_CHECKS = 20;
export const MAX_TASK_CHECK_OUTPUT_BYTES = 8 * 1024;
export const MAX_TASK_PREAMBLE_BYTES = 2 * 1024;
export const MAX_TASK_CHECK_NAME_LENGTH = 64;
export const MAX_TASK_CHECK_COMMAND_LENGTH = 1_000;

/** Statuses in the order the task list groups them (most actionable first). */
export const TASK_STATUS_ORDER: readonly TaskStatus[] = ['working', 'blocked', 'review', 'backlog', 'done', 'archived'];

const TASK_STATUS_SET: ReadonlySet<string> = new Set(TASK_STATUS_ORDER);

/** Legal transitions. `archived` is terminal; `done` is only reachable from `review`. */
export const TASK_STATUS_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  backlog: ['working', 'archived'],
  working: ['review', 'blocked', 'archived'],
  review: ['working', 'blocked', 'done', 'archived'],
  blocked: ['working', 'review', 'archived'],
  done: ['archived'],
  archived: [],
};

const TASK_CHECK_STATUSES = new Set(['pending', 'running', 'passed', 'failed', 'skipped']);

/** `tsk_` + 16 lowercase hex characters. */
export function newTaskId(): string {
  return `${TASK_ID_PREFIX}${randomBytes(8).toString('hex')}`;
}

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && TASK_STATUS_SET.has(value);
}

export function taskStatusError(value: unknown): string | null {
  return isTaskStatus(value) ? null : `status must be one of: ${TASK_STATUS_ORDER.join(', ')}.`;
}

/** Why `title` is not a valid task title, or null. */
export function taskTitleError(title: unknown): string | null {
  if (typeof title !== 'string' || title.trim().length === 0) return 'A task title is required.';
  if (title.length > MAX_TASK_TITLE_LENGTH) return `A task title is at most ${MAX_TASK_TITLE_LENGTH} characters.`;
  return null;
}

/** Why `goal` is not a valid task goal, or null. */
export function taskGoalError(goal: unknown): string | null {
  if (typeof goal !== 'string' || goal.trim().length === 0) return 'A task goal is required.';
  if (goal.length > MAX_TASK_GOAL_LENGTH) return `A task goal is at most ${MAX_TASK_GOAL_LENGTH} characters.`;
  return null;
}

/** Why `definitionOfDone` is not valid, or null. An empty string is allowed (clears it). */
export function taskDefinitionOfDoneError(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') return 'definitionOfDone must be a string.';
  if (value.length > MAX_TASK_DEFINITION_LENGTH)
    return `definitionOfDone is at most ${MAX_TASK_DEFINITION_LENGTH} characters.`;
  return null;
}

/** Whether a human/server transition is legal. Same status is a no-op, not a transition. */
export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  if (from === to) return true;
  return TASK_STATUS_TRANSITIONS[from].includes(to);
}

/** Why `from → to` is not allowed, or null. */
export function taskTransitionError(from: TaskStatus, to: TaskStatus): string | null {
  if (canTransitionTaskStatus(from, to)) return null;
  return `A task cannot move from ${from} to ${to}.`;
}

/**
 * A filesystem/branch-safe slug for a task title: lowercase ASCII letters, digits, `.`, `_`,
 * `-`, at most 48 characters, always starting with a letter or digit. Falls back to
 * `task-<id suffix>` for a title with no usable characters.
 */
export function taskSlug(title: string, id?: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/[._-]{2,}/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .slice(0, 48)
    .replace(/[^a-z0-9]+$/g, '');
  if (base.length > 0 && !base.includes('..') && !base.endsWith('.') && !base.toLowerCase().endsWith('.lock')) {
    return base;
  }
  const suffix = (id ?? newTaskId()).replace(/^tsk_/, '').slice(0, 8);
  return `task-${suffix}`;
}

/** The task's branch convention: `codeman/<slug>`. */
export function taskBranch(slug: string): string {
  return `codeman/${slug}`;
}

/** Cut UTF-8 text to at most `maxBytes`, appending `…` when it was cut. */
export function truncateTaskText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  if (maxBytes <= 3) return '';
  let out = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (used + size > maxBytes - 3) break;
    out += char;
    used += size;
  }
  return `${out}…`;
}

/** Keep the last `maxBytes` of UTF-8 text (drops a partial first character). */
export function tailTaskText(text: string, maxBytes: number): string {
  const buf = Buffer.from(text);
  if (buf.length <= maxBytes) return text;
  return buf
    .subarray(buf.length - maxBytes)
    .toString('utf8')
    .replace(/^\uFFFD/, '');
}

/** Validate and bound one check. Throws on an invalid shape; callers validate first. */
export function normalizeTaskCheck(check: TaskCheck): TaskCheck {
  const name = check.name.trim();
  const command = check.command.trim();
  if (name.length === 0 || name.length > MAX_TASK_CHECK_NAME_LENGTH) {
    throw new Error(`A check name is 1-${MAX_TASK_CHECK_NAME_LENGTH} characters.`);
  }
  if (command.length === 0 || command.length > MAX_TASK_CHECK_COMMAND_LENGTH) {
    throw new Error(`A check command is 1-${MAX_TASK_CHECK_COMMAND_LENGTH} characters.`);
  }
  if (!TASK_CHECK_STATUSES.has(check.status)) throw new Error(`Unknown check status: ${String(check.status)}.`);
  return {
    name,
    command,
    status: check.status,
    ...(typeof check.exitCode === 'number' && Number.isInteger(check.exitCode) ? { exitCode: check.exitCode } : {}),
    ...(typeof check.startedAt === 'number' ? { startedAt: check.startedAt } : {}),
    ...(typeof check.finishedAt === 'number' ? { finishedAt: check.finishedAt } : {}),
    ...(typeof check.outputTail === 'string' && check.outputTail.length > 0
      ? { outputTail: tailTaskText(check.outputTail, MAX_TASK_CHECK_OUTPUT_BYTES) }
      : {}),
  };
}

/** Keep the newest {@link MAX_TASK_CHECKS} checks, each normalized and bounded. */
export function normalizeTaskChecks(checks: readonly TaskCheck[] | undefined): TaskCheck[] {
  if (!Array.isArray(checks)) return [];
  return checks.slice(-MAX_TASK_CHECKS).map(normalizeTaskCheck);
}

/** Keep the newest {@link MAX_TASK_SESSIONS} session ids, de-duplicated in order. */
export function normalizeSessionIds(ids: readonly string[] | undefined): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(-MAX_TASK_SESSIONS);
}

/** The first prompt a task session receives. Always < {@link MAX_TASK_PREAMBLE_BYTES}. */
export function taskPreamble(
  task: Pick<Task, 'id' | 'title' | 'goal' | 'branch' | 'worktreePath' | 'definitionOfDone'>
): string {
  const fixedLines = [
    `TASK ${task.id}: ${task.title}`,
    `Branch: ${task.branch || '(not created yet)'}`,
    ...(task.worktreePath ? [`Worktree: ${task.worktreePath}`] : []),
  ];
  const rules =
    'Rules: work only in this worktree; run the checks before reporting done; report with `codeman agent report <lead> "<summary>"`.';
  const dodLine = (value: string) => `Definition of done: ${value || '(not specified)'}`;
  const goalLine = (value: string) => `Goal: ${value}`;

  // Fixed text first, then split what remains between the goal (the important part) and the
  // definition of done. A final whole-text cut is a belt-and-braces bound.
  const fixed = [...fixedLines, dodLine(task.definitionOfDone ?? ''), rules].join('\n');
  const remaining = Math.max(0, MAX_TASK_PREAMBLE_BYTES - Buffer.byteLength(fixed) - 16);
  const goalBudget = Math.max(80, Math.floor(remaining * 0.7));
  const dodBudget = Math.max(40, remaining - goalBudget);
  const text = [
    ...fixedLines,
    goalLine(truncateTaskText(task.goal, goalBudget)),
    dodLine(truncateTaskText(task.definitionOfDone ?? '', dodBudget)),
    rules,
  ].join('\n');
  return truncateTaskText(text, MAX_TASK_PREAMBLE_BYTES);
}

/** A defensive copy so a caller cannot mutate the store's records. */
export function cloneTask(task: Task): Task {
  return {
    ...task,
    sessionIds: [...task.sessionIds],
    checks: task.checks.map((check) => ({ ...check })),
  };
}
