/** @fileoverview Usage panel (plan windows + per-session tokens) in the token-stats modal. */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

interface FakeElement {
  innerHTML: string;
}

function loadPanels() {
  const source = readFileSync(resolve(import.meta.dirname, '../src/web/public/panels-ui.js'), 'utf8');
  const els: Record<string, FakeElement> = {
    usagePlanLimits: { innerHTML: '' },
    usageSessions: { innerHTML: '' },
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
    document: { getElementById: (id: string) => els[id] ?? null },
    window: {},
    navigator: {},
    localStorage: { getItem: () => null, setItem: () => undefined },
  });
  vm.runInContext(source, context);
  const app = Object.create((CodemanApp as unknown as { prototype: object }).prototype) as {
    planUsage: unknown;
    sessions: Map<string, unknown>;
    formatTokens: (n: number) => string;
    renderUsagePlan: () => void;
    renderUsageSessions: () => void;
  };
  app.formatTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return { app, els };
}

describe('usage panel', () => {
  it('renders the plan windows in provider order with percentages', () => {
    const { app, els } = loadPanels();
    app.planUsage = {
      fiveHour: { usedPercentage: 42, resetAt: 1000 },
      sevenDay: { usedPercentage: 71, resetAt: 2000 },
      codex: { sevenDay: { usedPercentage: 30, resetAt: 3000 } },
      copilot: { monthly: { usedPercentage: 90, used: 9, limit: 10, resetAt: 4000 } },
    };

    app.renderUsagePlan();

    const html = els.usagePlanLimits.innerHTML;
    expect(html).toContain('Plan limits');
    expect(html).toContain('>Claude<');
    expect(html).toContain('>Codex<');
    expect(html).toContain('>Copilot<');
    expect(html.indexOf('Claude')).toBeLessThan(html.indexOf('Codex'));
    expect(html.indexOf('Codex')).toBeLessThan(html.indexOf('Copilot'));
    expect(html).toContain('42%');
    expect(html).toContain('71%');
    expect(html).toContain('30%');
    expect(html).toContain('90%');
    expect(html).toContain('not subscription spend');
  });

  it('omits a provider with no plan windows instead of inventing zeros', () => {
    const { app, els } = loadPanels();
    app.planUsage = { sevenDay: { usedPercentage: 12, resetAt: 2000 } };

    app.renderUsagePlan();

    const html = els.usagePlanLimits.innerHTML;
    expect(html).toContain('Claude');
    expect(html).not.toContain('Codex');
    expect(html).not.toContain('Copilot');
    expect(html).not.toContain('0%');
  });

  it('sorts sessions by total tokens and escapes the name', () => {
    const { app, els } = loadPanels();
    app.sessions = new Map([
      ['a', { name: '<img src=x>', mode: 'claude', tokens: { input: 1000, output: 500 }, totalCost: 0.12 }],
      ['b', { name: 'beta', mode: 'codex', tokens: { input: 2000, output: 1000 }, totalCost: 0 }],
    ]);

    app.renderUsageSessions();

    const html = els.usageSessions.innerHTML;
    expect(html).toContain('By session');
    expect(html.indexOf('beta')).toBeLessThan(html.indexOf('&lt;img'));
    expect(html).not.toContain('<img src=x>');
    expect(html).toContain('2.0k');
    expect(html).toContain('1.0k');
    expect(html).toContain('$0.12');
    expect(html).toContain('Total');
  });

  it('shows an empty state when no active session has tokens', () => {
    const { app, els } = loadPanels();
    app.sessions = new Map([['a', { name: 'idle', tokens: { input: 0, output: 0 } }]]);

    app.renderUsageSessions();

    expect(els.usageSessions.innerHTML).toContain('No active-session token data yet.');
  });
});
