/**
 * @fileoverview Pure workspace Task model: validation, status transitions, slugs and the
 * bounded first-prompt preamble. No IO.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_TASK_CHECK_OUTPUT_BYTES,
  MAX_TASK_CHECKS,
  MAX_TASK_DEFINITION_LENGTH,
  MAX_TASK_GOAL_LENGTH,
  MAX_TASK_PREAMBLE_BYTES,
  MAX_TASK_SESSIONS,
  MAX_TASK_TITLE_LENGTH,
  TASK_STATUS_TRANSITIONS,
  canTransitionTaskStatus,
  cloneTask,
  isTaskStatus,
  newTaskId,
  normalizeSessionIds,
  normalizeTaskCheck,
  normalizeTaskChecks,
  tailTaskText,
  taskBranch,
  taskDefinitionOfDoneError,
  taskGoalError,
  taskPreamble,
  taskSlug,
  taskStatusError,
  taskTitleError,
  taskTransitionError,
  truncateTaskText,
  type Task,
} from '../src/tasks.js';

const baseTask: Task = {
  id: 'tsk_0123456789abcdef',
  title: 'Fix checkout timeout',
  goal: 'Payments hang on slow networks. Add a 10s timeout with one retry and a regression test.',
  caseName: 'acme-web',
  repoRoot: '/tmp/acme-web',
  baseBranch: 'HEAD',
  branch: 'codeman/fix-checkout-timeout',
  worktreePath: '/tmp/acme-web/.claude/worktrees/fix-checkout-timeout',
  sessionIds: ['s1'],
  status: 'working',
  checks: [],
  createdAt: 1,
  updatedAt: 2,
};

describe('task validation', () => {
  it('accepts normal titles/goals and rejects empty/overlong values', () => {
    expect(taskTitleError('Fix it')).toBeNull();
    expect(taskTitleError('')).toContain('required');
    expect(taskTitleError('   ')).toContain('required');
    expect(taskTitleError(42)).toContain('required');
    expect(taskTitleError('x'.repeat(MAX_TASK_TITLE_LENGTH + 1))).toContain('at most');

    expect(taskGoalError('Do the thing')).toBeNull();
    expect(taskGoalError('')).toContain('required');
    expect(taskGoalError('x'.repeat(MAX_TASK_GOAL_LENGTH + 1))).toContain('at most');

    expect(taskDefinitionOfDoneError(undefined)).toBeNull();
    expect(taskDefinitionOfDoneError('')).toBeNull();
    expect(taskDefinitionOfDoneError('x'.repeat(MAX_TASK_DEFINITION_LENGTH + 1))).toContain('at most');
    expect(taskDefinitionOfDoneError(7)).toContain('string');
  });

  it('knows every status and rejects anything else', () => {
    for (const status of ['backlog', 'working', 'review', 'blocked', 'done', 'archived'] as const) {
      expect(isTaskStatus(status)).toBe(true);
      expect(taskStatusError(status)).toBeNull();
    }
    expect(isTaskStatus('running')).toBe(false);
    expect(taskStatusError('running')).toContain('status must be one of');
    expect(taskStatusError(undefined)).toContain('status must be one of');
  });
});

describe('task status transitions', () => {
  it('follows the documented lifecycle and refuses shortcuts', () => {
    expect(canTransitionTaskStatus('backlog', 'working')).toBe(true);
    expect(canTransitionTaskStatus('working', 'review')).toBe(true);
    expect(canTransitionTaskStatus('working', 'blocked')).toBe(true);
    expect(canTransitionTaskStatus('review', 'done')).toBe(true);
    expect(canTransitionTaskStatus('blocked', 'working')).toBe(true);
    expect(canTransitionTaskStatus('done', 'archived')).toBe(true);

    expect(canTransitionTaskStatus('backlog', 'done')).toBe(false);
    expect(canTransitionTaskStatus('working', 'done')).toBe(false);
    expect(canTransitionTaskStatus('archived', 'working')).toBe(false);
    expect(canTransitionTaskStatus('done', 'working')).toBe(false);
    expect(taskTransitionError('backlog', 'done')).toContain('cannot move');
    expect(taskTransitionError('working', 'review')).toBeNull();
    // Same status is a no-op, not an illegal transition.
    expect(canTransitionTaskStatus('working', 'working')).toBe(true);
    expect(TASK_STATUS_TRANSITIONS.archived).toEqual([]);
  });
});

describe('task slug and branch', () => {
  it('makes a filesystem-safe slug from a title', () => {
    expect(taskSlug('Fix checkout timeout')).toBe('fix-checkout-timeout');
    expect(taskSlug('  Fix: checkout / timeout!  ')).toBe('fix-checkout-timeout');
    expect(taskSlug('a'.repeat(80))).toHaveLength(48);
    expect(taskSlug('...')).toMatch(/^task-[0-9a-f]{8}$/);
    expect(taskSlug('', 'tsk_0123456789abcdef')).toBe('task-01234567');
    expect(taskSlug('Fix checkout timeout')).not.toContain('..');
    expect(taskBranch('fix-checkout-timeout')).toBe('codeman/fix-checkout-timeout');
  });
});

describe('task preamble', () => {
  it('contains the task identity, branch, goal and rules', () => {
    const text = taskPreamble(baseTask);
    expect(text).toContain(`TASK ${baseTask.id}: ${baseTask.title}`);
    expect(text).toContain(`Branch: ${baseTask.branch}`);
    expect(text).toContain(`Worktree: ${baseTask.worktreePath}`);
    expect(text).toContain('Goal: Payments hang');
    expect(text).toContain('Definition of done: (not specified)');
    expect(text).toContain('work only in this worktree');
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_TASK_PREAMBLE_BYTES);
  });

  it('stays under 2 KB with a huge goal and definition of done', () => {
    const text = taskPreamble({
      ...baseTask,
      goal: 'g'.repeat(MAX_TASK_GOAL_LENGTH),
      definitionOfDone: 'd'.repeat(MAX_TASK_DEFINITION_LENGTH),
    });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MAX_TASK_PREAMBLE_BYTES);
    expect(text).toContain('Goal: ');
    expect(text).toContain('Definition of done: ');
    expect(text).toContain('Rules: work only in this worktree');
  });

  it('handles a backlog task with no worktree yet', () => {
    const text = taskPreamble({ ...baseTask, branch: '', worktreePath: '' });
    expect(text).toContain('Branch: (not created yet)');
    expect(text).not.toContain('Worktree:');
  });
});

describe('bounded helpers', () => {
  it('truncates text by UTF-8 bytes, not code units', () => {
    const text = '🙂'.repeat(100);
    const cut = truncateTaskText(text, 21);
    expect(Buffer.byteLength(cut)).toBeLessThanOrEqual(21);
    expect(cut.endsWith('…')).toBe(true);
    expect(truncateTaskText('short', 21)).toBe('short');
  });

  it('keeps the tail of a long output', () => {
    const tail = tailTaskText('a'.repeat(100) + 'END', 10);
    expect(tail.length).toBe(10);
    expect(tail.endsWith('END')).toBe(true);
  });

  it('normalizes checks and bounds their output', () => {
    const check = normalizeTaskCheck({
      name: ' test ',
      command: ' pnpm test ',
      status: 'failed',
      exitCode: 1,
      outputTail: 'x'.repeat(MAX_TASK_CHECK_OUTPUT_BYTES * 2) + 'END',
    });
    expect(check).toMatchObject({ name: 'test', command: 'pnpm test', status: 'failed', exitCode: 1 });
    expect(Buffer.byteLength(check.outputTail ?? '')).toBeLessThanOrEqual(MAX_TASK_CHECK_OUTPUT_BYTES);
    expect(check.outputTail?.endsWith('END')).toBe(true);

    expect(() => normalizeTaskCheck({ name: '', command: 'x', status: 'passed' })).toThrow('check name');
    expect(() => normalizeTaskCheck({ name: 'x', command: '', status: 'passed' })).toThrow('check command');
    expect(() => normalizeTaskCheck({ name: 'x', command: 'y', status: 'unknown' as unknown as 'passed' })).toThrow(
      'Unknown check status'
    );
  });

  it('caps checks and session history, newest last', () => {
    const checks = Array.from({ length: MAX_TASK_CHECKS + 5 }, (_, index) => ({
      name: `c${index}`,
      command: 'true',
      status: 'passed' as const,
    }));
    const normalized = normalizeTaskChecks(checks);
    expect(normalized).toHaveLength(MAX_TASK_CHECKS);
    expect(normalized[0].name).toBe('c5');
    expect(normalized.at(-1)?.name).toBe(`c${MAX_TASK_CHECKS + 4}`);

    const ids = Array.from({ length: MAX_TASK_SESSIONS + 5 }, (_, index) => `s${index}`);
    ids.push('s0');
    const sessions = normalizeSessionIds(ids);
    expect(sessions).toHaveLength(MAX_TASK_SESSIONS);
    expect(sessions[0]).toBe('s5');
    expect(sessions.at(-1)).toBe(`s${MAX_TASK_SESSIONS + 4}`);
    expect(new Set(sessions).size).toBe(sessions.length);
  });

  it('clones without sharing arrays', () => {
    const copy = cloneTask(baseTask);
    copy.sessionIds.push('s2');
    copy.checks.push({ name: 'x', command: 'y', status: 'passed' });
    expect(baseTask.sessionIds).toEqual(['s1']);
    expect(baseTask.checks).toEqual([]);
  });

  it('mints tsk_ ids', () => {
    const id = newTaskId();
    expect(id).toMatch(/^tsk_[0-9a-f]{16}$/);
    expect(newTaskId()).not.toBe(id);
  });
});
