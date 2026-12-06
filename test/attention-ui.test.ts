/** @fileoverview Attention feed drawer rendering (src/web/public/attention-ui.js). */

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
