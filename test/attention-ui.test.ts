/** @fileoverview Attention feed drawer rendering (src/web/public/attention-ui.js). */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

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
  textContent = '';
  title = '';
  style: Record<string, string> = {};
  readonly classList = new FakeClassList();
  readonly attrs: Record<string, string> = {};
  setAttribute(name: string, value: string): void {
    this.attrs[name] = value;
  }
}

function loadAttentionUi() {
  const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/attention-ui.js'), 'utf8');
  const elements: Record<string, FakeElement> = {
    attentionBtn: new FakeElement(),
    attentionBadge: new FakeElement(),
    attentionDrawer: new FakeElement(),
    attentionList: new FakeElement(),
  };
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
  });
  vm.runInContext(source, context);
  const app = Object.create((CodemanApp as unknown as { prototype: object }).prototype) as {
    attentionItems: Map<string, unknown>;
    attentionUnread: number;
    renderAttention: () => void;
    openAttentionDrawer: () => void;
    closeAttentionDrawer: () => void;
    _attentionCardHtml: (item: unknown) => string;
    _onAttentionItem: (item: unknown) => void;
  };
  app.attentionItems = new Map();
  app.attentionUnread = 0;
  return { app, elements };
}

const baseItem = {
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'approval',
  title: 'Permission requested',
  summary: 'alpha is waiting for your approval',
  sessionId: 's1',
  sessionName: 'alpha',
  createdAt: Date.now() - 5 * 60 * 1000,
};

describe('attention drawer', () => {
  it('shows the bell and count only while something is unread', () => {
    const { app, elements } = loadAttentionUi();
    app.attentionItems.set(baseItem.id, baseItem);
    app.attentionUnread = 1;

    app.renderAttention();

    expect(elements.attentionBtn.classList.contains('btn-attention--hidden')).toBe(false);
    expect(elements.attentionBadge.textContent).toBe('1');
    expect(elements.attentionBadge.style.display).toBe('');

    app.attentionUnread = 0;
    app.renderAttention();
    expect(elements.attentionBtn.classList.contains('btn-attention--hidden')).toBe(true);
    expect(elements.attentionBadge.style.display).toBe('none');
  });

  it('groups unread items under Needs you and read items under Earlier', () => {
    const { app, elements } = loadAttentionUi();
    const read = {
      ...baseItem,
      id: '22222222-2222-4222-8222-222222222222',
      title: 'Old report',
      kind: 'report',
      readAt: Date.now(),
    };
    app.attentionItems.set(baseItem.id, baseItem);
    app.attentionItems.set(read.id, read);
    app.attentionUnread = 1;
    app.openAttentionDrawer();

    const html = elements.attentionList.innerHTML;
    expect(html).toContain('Needs you');
    expect(html).toContain('Earlier');
    expect(html.indexOf('Permission requested')).toBeLessThan(html.indexOf('Old report'));
    expect(elements.attentionDrawer.classList.contains('open')).toBe(true);
    expect(elements.attentionBtn.attrs['aria-expanded']).toBe('true');

    app.closeAttentionDrawer();
    expect(elements.attentionDrawer.classList.contains('open')).toBe(false);
  });

  it('escapes every caller-written field on a card', () => {
    const { app } = loadAttentionUi();
    const html = app._attentionCardHtml({
      ...baseItem,
      title: '<b>title</b>',
      summary: '<img src=x onerror=alert(1)>',
      sessionName: '<script>',
      kind: 'question',
    });
    expect(html).toContain('&lt;b&gt;title&lt;/b&gt;');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
    expect(html).toContain('attention-kind-question');
  });

  it('renders an empty state with no items', () => {
    const { app, elements } = loadAttentionUi();
    app.openAttentionDrawer();
    expect(elements.attentionList.innerHTML).toContain('Nothing waiting on you');
  });
});

// A Wave 8 task item opens the Workspace Tasks pane, not the session; the
// session is only the fallback when the task is gone. A session-less task item
// must not claim a session is unavailable.
describe('attention item navigation', () => {
  function withNavigation() {
    const { app, elements } = loadAttentionUi();
    const a = app as unknown as Record<string, any>;
    a.markAttentionRead = vi.fn(async () => {});
    a.closeAttentionDrawer = vi.fn();
    a.openTasks = vi.fn(async () => {});
    a.selectTask = vi.fn(async (id: string) => {
      a.workspaceTaskDetail = { id };
    });
    a.closeTasks = vi.fn();
    a.selectSession = vi.fn();
    a.showToast = vi.fn();
    a.sessions = new Map([['s1', { id: 's1' }]]);
    return { app: a, elements };
  }

  it('opens the task and does not select its session', async () => {
    const { app } = withNavigation();
    app.attentionItems.set('item-1', { ...baseItem, id: 'item-1', taskId: 'tsk_1' });

    await app.openAttentionItem('item-1');

    expect(app.markAttentionRead).toHaveBeenCalledWith('item-1', true);
    expect(app.closeAttentionDrawer).toHaveBeenCalled();
    expect(app.openTasks).toHaveBeenCalledTimes(1);
    expect(app.selectTask).toHaveBeenCalledWith('tsk_1');
    expect(app.selectSession).not.toHaveBeenCalled();
    expect(app.showToast).not.toHaveBeenCalled();
  });

  it('offers an open button for a session-less task item, labelled for the task', () => {
    const { app } = withNavigation();
    const html = app._attentionCardHtml({ ...baseItem, id: 'task-only', sessionId: undefined, taskId: 'tsk_1' });
    expect(html).toContain("openAttentionItem('task-only')");
    expect(html).toContain('Open task');
    expect(html).not.toContain('Open session');
  });

  it('keeps the Open session label for a session-only item', () => {
    const { app } = withNavigation();
    const html = app._attentionCardHtml({ ...baseItem, id: 'session-only' });
    expect(html).toContain('Open session');
  });

  it('falls back to the live session when the task is gone', async () => {
    const { app } = withNavigation();
    app.selectTask = vi.fn(async () => {});
    app.attentionItems.set('item-1', { ...baseItem, id: 'item-1', taskId: 'tsk_gone' });

    await app.openAttentionItem('item-1');

    expect(app.closeTasks).toHaveBeenCalled();
    expect(app.selectSession).toHaveBeenCalledWith('s1');
    expect(app.showToast).not.toHaveBeenCalled();
  });

  it('does not claim a session is gone for a session-less task item', async () => {
    const { app } = withNavigation();
    app.selectTask = vi.fn(async () => {});
    app.attentionItems.set('item-1', { ...baseItem, id: 'item-1', taskId: 'tsk_gone', sessionId: undefined });

    await app.openAttentionItem('item-1');

    expect(app.closeTasks).toHaveBeenCalled();
    expect(app.selectSession).not.toHaveBeenCalled();
    expect(app.showToast).not.toHaveBeenCalled();
  });

  it('still reports a missing session when the task and its session are both gone', async () => {
    const { app } = withNavigation();
    app.selectTask = vi.fn(async () => {});
    app.sessions = new Map();
    app.attentionItems.set('item-1', { ...baseItem, id: 'item-1', taskId: 'tsk_gone' });

    await app.openAttentionItem('item-1');

    expect(app.closeTasks).toHaveBeenCalled();
    expect(app.showToast).toHaveBeenCalledWith('That session is no longer available', 'warning');
  });

  it('keeps the session-only behaviour for an item without a task', async () => {
    const { app } = withNavigation();
    app.attentionItems.set('item-1', { ...baseItem, id: 'item-1' });

    await app.openAttentionItem('item-1');

    expect(app.openTasks).not.toHaveBeenCalled();
    expect(app.selectTask).not.toHaveBeenCalled();
    expect(app.selectSession).toHaveBeenCalledWith('s1');
  });
});
