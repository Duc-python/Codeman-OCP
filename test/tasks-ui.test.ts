/** @fileoverview Tasks list/detail rendering (src/web/public/tasks-ui.js). */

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
  focus(): void {}
}

function loadTasksUi() {
  const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/tasks-ui.js'), 'utf8');
  const elements: Record<string, FakeElement> = {};
  for (const id of [
    'tasksModal',
    'tasksSearch',
    'tasksStatusFilter',
    'tasksList',
    'taskDetail',
    'taskActivity',
    'taskCreateModal',
    'taskTitleInput',
    'taskGoalInput',
    'taskCaseInput',
    'taskBaseBranchInput',
    'taskDodInput',
    'taskStartImmediately',
    'taskCreateError',
  ]) {
    elements[id] = new FakeElement();
  }
  const escapeHtml = (value: unknown): string =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string
    );
  const CodemanApp = function CodemanApp() {};
  const context = vm.createContext({
    console,
    CodemanApp,
    escapeHtml,
    document: { getElementById: (id: string) => elements[id] ?? null },
    window: {},
    navigator: {},
    localStorage: { getItem: () => null, setItem: () => undefined },
    encodeURIComponent,
    confirm: () => true,
  });
  vm.runInContext(source, context);
  const app = Object.create((CodemanApp as unknown as { prototype: object }).prototype) as {
    workspaceTasks: unknown[];
    workspaceTaskDetail: unknown;
    workspaceTaskSessions: unknown[];
    sessions: Map<string, unknown>;
    renderTasks: () => void;
    renderTaskDetail: () => void;
    _taskTokenTotals: (task: unknown) => string;
    formatTokens: (n: number) => string;
  };
  app.workspaceTasks = [];
  app.workspaceTaskDetail = null;
  app.workspaceTaskSessions = [];
  app.sessions = new Map();
  app.formatTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return { app, elements };
}

const task = {
  id: 'tsk_0123456789abcdef',
  title: 'Fix checkout timeout',
  goal: 'Add a 10s timeout with one retry.',
  caseName: 'store',
  branch: 'codeman/checkout-timeout',
  worktreePath: '/tmp/wt/checkout-timeout',
  sessionIds: ['s1'],
  status: 'review',
  checks: [],
  createdAt: 1000,
  updatedAt: Date.now() - 60_000,
};

describe('tasks UI', () => {
  it('groups tasks by status, newest group first, and escapes titles', () => {
    const { app, elements } = loadTasksUi();
    app.workspaceTasks = [
      task,
      { ...task, id: 'tsk_ffffffffffffffff', title: '<img src=x>', status: 'working' },
      { ...task, id: 'tsk_0000000000000000', title: 'Old', status: 'archived' },
    ];
    app.renderTasks();

    const html = elements.tasksList.innerHTML;
    expect(html.indexOf('Working')).toBeLessThan(html.indexOf('Ready to review'));
    expect(html.indexOf('Ready to review')).toBeLessThan(html.indexOf('Archived'));
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('data-task-id="tsk_0123456789abcdef"');
  });

  it('filters by search text and status', () => {
    const { app, elements } = loadTasksUi();
    app.workspaceTasks = [
      task,
      {
        ...task,
        id: 'tsk_ffffffffffffffff',
        title: 'Other',
        goal: 'Something else entirely.',
        branch: 'codeman/other',
        status: 'working',
      },
    ];
    elements.tasksSearch.value = 'checkout';
    app.renderTasks();
    expect(elements.tasksList.innerHTML).toContain('Fix checkout timeout');
    expect(elements.tasksList.innerHTML).not.toContain('Other');

    elements.tasksSearch.value = '';
    elements.tasksStatusFilter.value = 'working';
    app.renderTasks();
    expect(elements.tasksList.innerHTML).toContain('Other');
    expect(elements.tasksList.innerHTML).not.toContain('Fix checkout timeout');
  });

  it('offers review actions and a done gate in the detail pane', () => {
    const { app, elements } = loadTasksUi();
    app.workspaceTaskDetail = task;
    app.workspaceTaskSessions = [{ id: 's1', name: 'task: checkout', mode: 'claude', status: 'idle' }];
    app.sessions.set('s1', { id: 's1', name: 'task: checkout', status: 'idle', tokens: { input: 1200, output: 800 } });
    app.renderTaskDetail();

    const html = elements.taskDetail.innerHTML;
    expect(html).toContain('Fix checkout timeout');
    expect(html).toContain('Ready to review');
    expect(html).toContain('Mark done');
    expect(html).toContain('Open session');
    expect(html).toContain('Archive');
    expect(html).toContain('1.2k in · 800 out');
  });

  it('offers Start for a backlog task and no done action before review', () => {
    const { app, elements } = loadTasksUi();
    app.workspaceTaskDetail = { ...task, status: 'backlog', sessionIds: [], branch: '', worktreePath: '' };
    app.workspaceTaskSessions = [];
    app.renderTaskDetail();
    const html = elements.taskDetail.innerHTML;
    expect(html).toContain('>Start<');
    expect(html).not.toContain('Mark done');
    expect(html).not.toContain('Draft PR');
  });

  it('shows the empty state before a task is selected', () => {
    const { app, elements } = loadTasksUi();
    app.renderTaskDetail();
    expect(elements.taskDetail.innerHTML).toContain('Select a task');
  });

  it('loads the task activity strip filtered by task and escapes its text', async () => {
    const { app, elements } = loadTasksUi();
    app.workspaceTaskDetail = task;
    let requested = '';
    (app as unknown as { _apiJson: (path: string) => Promise<unknown> })._apiJson = async (path: string) => {
      requested = path;
      return {
        items: [
          {
            id: 'att_1',
            kind: 'approval',
            title: 'Permission requested',
            summary: '<img src=x onerror=alert(1)>',
            createdAt: Date.now() - 3000,
            taskId: task.id,
          },
        ],
      };
    };
    await (app as unknown as { _loadTaskActivity: (id: string) => Promise<void> })._loadTaskActivity(task.id);

    expect(requested).toContain(`taskId=${task.id}`);
    expect(requested).toContain('all=1');
    expect(requested).toContain('limit=5');
    const html = elements.taskActivity.innerHTML;
    expect(html).toContain('Permission requested');
    expect(html).toContain('&lt;img src=x');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('unread');
  });

  it('refreshes the strip only for an item stamped with the selected task', async () => {
    const { app, elements } = loadTasksUi();
    elements.tasksModal.classList.add('active');
    app.workspaceTaskDetail = task;
    app.workspaceTaskAttention = { taskId: task.id, items: [] };
    const loads: string[] = [];
    (app as unknown as { _loadTaskActivity: (id: string) => Promise<void> })._loadTaskActivity = async (id: string) => {
      loads.push(id);
    };
    (app as unknown as { _onTaskAttentionEvent: (item: unknown) => void })._onTaskAttentionEvent({ taskId: 'other' });
    expect(loads).toEqual([]);
    (app as unknown as { _onTaskAttentionEvent: (item: unknown) => void })._onTaskAttentionEvent({ taskId: task.id });
    expect(loads).toEqual([task.id]);
  });
});
