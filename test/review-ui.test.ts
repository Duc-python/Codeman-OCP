/** @fileoverview Review editor inside the Git panel (src/web/public/review-ui.js). */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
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
  disabled = false;
  focused = false;
  selectionStart = 0;
  selectionEnd = 0;
  readonly dataset: Record<string, string> = {};
  readonly classList = new FakeClassList();
  readonly listeners: Record<string, Array<(event: unknown) => void>> = {};
  addEventListener(name: string, fn: (event: unknown) => void): void {
    (this.listeners[name] ||= []).push(fn);
  }
  insertAdjacentHTML(position: string, html: string): void {
    expect(position).toBe('beforeend');
    this.innerHTML += html;
  }
  setAttribute(name: string, value: string): void {
    if (name === 'aria-busy') this.dataset.ariaBusy = value;
  }
  removeAttribute(name: string): void {
    if (name === 'aria-busy') delete this.dataset.ariaBusy;
  }
  focus(): void {
    this.focused = true;
  }
  contains(): boolean {
    return false;
  }
}

type ReviewApp = {
  activeSessionId: string | null;
  sessions: Map<string, { workingDir?: string; remote?: boolean; docker?: boolean; isAdopted?: boolean }>;
  _review: ReviewState | null;
  _reviewDraft: ReviewDraft | null;
  $: (id: string) => FakeElement | null;
  _apiJson: (path: string) => Promise<unknown>;
  _api: (path: string, opts?: unknown) => Promise<unknown>;
  _isGitStatusPanelOpen: () => boolean;
  _renderGitStatusPanel: () => void;
  formatRelativeTime?: (ts: number) => string;
  loadReviewPanelState: () => Promise<void>;
  loadReviewComments: () => Promise<void>;
  loadReviewPr: () => Promise<void>;
  loadReviewChecks: () => Promise<void>;
  _reviewSessionState: () => ReviewState | null;
  _reviewFileKey: (repoRoot: string, path: string) => string;
  _reviewRenderDiffContent: (body: FakeElement, view: unknown) => void;
  _reviewOpenComposer: (file: string, line: number, side: string) => void;
  _reviewSubmitComment: () => Promise<void>;
  _reviewCancelComposer: () => void;
  _reviewToggleResolved: (id: string) => Promise<void>;
  _reviewDeleteComment: (id: string) => Promise<void>;
  _reviewParseDiff: (diff: string) => Array<Record<string, unknown>>;
  _reviewPreserveFocus: () => void;
  _reviewRestoreFocus: (body: FakeElement) => void;
  setReviewUnresolvedOnly: (checked: boolean) => void;
  sendReview: () => Promise<void>;
  createDraftPr: () => Promise<void>;
  runReviewChecks: () => Promise<void>;
  _onReviewCheckProgress: (event: unknown) => void;
  _renderReviewToolbar: () => void;
  _reviewFileCommentCount: (file: { path: string }, repo: { repoRoot: string }) => number;
};

type ReviewState = {
  sessionId: string;
  comments: Array<Record<string, unknown>>;
  knownIds: Set<string>;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  unresolvedOnly: boolean;
  selected: Set<string>;
  sendBusy: boolean;
  status: string;
  statusKind: string;
  prView: unknown;
  prStored: unknown;
  prLoaded: boolean;
  prBusy: boolean;
  prReason: string | null;
  prCommand: string | null;
  prError: string | null;
  checks: Array<Record<string, unknown>>;
  checksLoaded: boolean;
  checksBusy: boolean;
  checksError: string | null;
};

type ReviewDraft = {
  sessionId: string;
  file: string;
  line: number;
  side: string;
  body: string;
  error: string;
  focus: boolean;
  busy?: boolean;
};

const PUBLIC = resolve(import.meta.dirname, '../src/web/public');
const MODULE = readFileSync(resolve(PUBLIC, 'review-ui.js'), 'utf8');
const I18N = readFileSync(resolve(PUBLIC, 'i18n.js'), 'utf8');
const INDEX = readFileSync(resolve(PUBLIC, 'index.html'), 'utf8');

const ELEMENT_IDS = [
  'reviewToolbar',
  'reviewCount',
  'reviewUnresolvedOnly',
  'reviewSendBtn',
  'reviewPrBtn',
  'reviewChecksBtn',
  'reviewToolbarStatus',
  'reviewPrResult',
  'reviewChecksResult',
  'gitStatusBody',
];

function loadReviewUi() {
  const elements: Record<string, FakeElement> = {};
  for (const id of ELEMENT_IDS) elements[id] = new FakeElement();
  const escapeHtml = (value: unknown): string =>
    String(value).replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] as string
    );
  const CodemanApp = function CodemanApp() {};
  const document = {
    activeElement: null as null | { id: string; selectionStart: number; selectionEnd: number },
    getElementById: (id: string) => elements[id] ?? null,
    createElement: () => new FakeElement(),
    body: new FakeElement(),
    execCommand: () => false,
  };
  const context = vm.createContext({
    console,
    CodemanApp,
    escapeHtml,
    document,
    window: {},
    navigator: {},
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Map,
    Set,
    Number,
    String,
    Object,
    Array,
    JSON,
    Promise,
    Error,
  });
  vm.runInContext(MODULE, context);
  const app = Object.create((CodemanApp as unknown as { prototype: object }).prototype) as ReviewApp;
  app.activeSessionId = 's1';
  app.sessions = new Map([['s1', { workingDir: '/repo' }]]);
  app._review = null;
  app._reviewDraft = null;
  app.$ = (id: string) => elements[id] ?? null;
  app._isGitStatusPanelOpen = () => true;
  app._renderGitStatusPanel = () => undefined;
  app.formatRelativeTime = () => '2m ago';
  app._apiJson = async () => null;
  app._api = async () => null;
  return { app, elements, document };
}

function stateOf(app: ReviewApp): ReviewState {
  const state = app._reviewSessionState();
  if (!state) throw new Error('missing review state');
  return state;
}

function comment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'rc_1',
    sessionId: 's1',
    file: 'src/a.ts',
    line: 2,
    side: 'new',
    body: 'Rename this',
    resolved: false,
    createdAt: 1000,
    ...overrides,
  };
}

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,3 @@',
  '-old line',
  '+new line',
  '+extra line',
  ' context line',
  '',
].join('\n');

function viewFor(): unknown {
  return {
    sessionId: 's1',
    repoRoot: '/repo',
    file: { path: 'src/a.ts' },
    result: { diff: DIFF, truncated: false, binary: false },
  };
}

function response(ok: boolean, status: number, payload: unknown) {
  return { ok, status, json: async () => payload };
}

function recordRequests(app: ReviewApp, responder: (path: string, opts: unknown) => Promise<unknown>) {
  const requests: Array<{ path: string; opts: unknown }> = [];
  app._api = async (path: string, opts?: unknown) => {
    requests.push({ path, opts });
    return responder(path, opts);
  };
  return requests;
}

describe('review UI', () => {
  it('renders the diff gutter and anchored comments, escaping every comment body', () => {
    const { app, elements } = loadReviewUi();
    const state = stateOf(app);
    state.loaded = true;
    state.comments = [
      comment({ id: 'rc_new', line: 2, side: 'new', body: '<img src=x onerror=alert(1)>' }),
      comment({ id: 'rc_old', line: 1, side: 'old', body: 'Old side note' }),
    ];
    app._reviewSyncSelection();

    app._reviewRenderDiffContent(elements.gitStatusBody, viewFor());
    const html = elements.gitStatusBody.innerHTML;

    expect(html).toContain('class="git-diff"');
    expect(html).toContain('data-review-action="compose"');
    expect(html).toContain('data-review-side="old"');
    expect(html).toContain('data-review-side="new"');
    expect(html).toContain('Old side note');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img src=x');
    // Both comments are anchored where their line is, in the thread block after the row.
    expect(html).toContain('class="review-thread"');
    expect(html.match(/class="review-comment-body"/g)?.length).toBe(2);
  });

  it('parses hunk counters into old/new line numbers', () => {
    const { app } = loadReviewUi();
    const rows = app._reviewParseDiff(DIFF);
    const numbers = rows.map((row) => [row.kind, row.oldNo ?? null, row.newNo ?? null]);
    expect(numbers).toEqual([
      ['meta', null, null],
      ['meta', null, null],
      ['meta', null, null],
      ['meta', null, null],
      ['hunk', null, null],
      ['del', 1, null],
      ['add', null, 1],
      ['add', null, 2],
      ['ctx', 2, 3],
    ]);
    // A conflict's combined diff has no single old/new number: no gutter, never a wrong anchor.
    const combined = app._reviewParseDiff('@@@ -1,2 -1,2 +1,2 @@@\n++both\n+ added\n');
    expect(combined.every((row) => row.oldNo === undefined && row.newNo === undefined)).toBe(true);
  });

  it('filters resolved comments and keeps the count honest', () => {
    const { app, elements } = loadReviewUi();
    const state = stateOf(app);
    state.loaded = true;
    state.comments = [
      comment({ id: 'rc_open', line: 2, side: 'new', body: 'Still open' }),
      comment({ id: 'rc_done', line: 1, side: 'old', body: 'Already done', resolved: true }),
    ];

    app._renderReviewToolbar();
    expect(elements.reviewCount.textContent).toBe('1 unresolved of 2');
    expect(elements.reviewUnresolvedOnly.checked).toBe(false);

    app._reviewRenderDiffContent(elements.gitStatusBody, viewFor());
    expect(elements.gitStatusBody.innerHTML).toContain('Already done');

    app.setReviewUnresolvedOnly(true);
    expect(elements.reviewUnresolvedOnly.checked).toBe(true);
    elements.gitStatusBody.innerHTML = '';
    app._reviewRenderDiffContent(elements.gitStatusBody, viewFor());
    expect(elements.gitStatusBody.innerHTML).toContain('Still open');
    expect(elements.gitStatusBody.innerHTML).not.toContain('Already done');
  });

  it('keeps an unsent draft across a repaint and posts the exact composer payload', async () => {
    const { app, elements } = loadReviewUi();
    const state = stateOf(app);
    state.loaded = true;

    app._reviewOpenComposer('src/a.ts', 2, 'new');
    app._reviewDraft!.body = 'Please rename this <now>';

    app._reviewRenderDiffContent(elements.gitStatusBody, viewFor());
    const first = elements.gitStatusBody.innerHTML;
    expect(first).toContain('review-composer-input');
    expect(first).toContain('Please rename this &lt;now&gt;');

    elements.gitStatusBody.innerHTML = '';
    app._reviewRenderDiffContent(elements.gitStatusBody, viewFor());
    expect(elements.gitStatusBody.innerHTML).toContain('Please rename this &lt;now&gt;');
    expect(app._reviewDraft!.body).toBe('Please rename this <now>');

    const requests = recordRequests(app, async () =>
      response(true, 200, {
        success: true,
        data: comment({ id: 'rc_added', body: 'Please rename this <now>' }),
      })
    );
    // No live textarea in this DOM: the draft is the source of truth, as in the browser before typing.
    await app._reviewSubmitComment();

    expect(requests).toHaveLength(1);
    expect(requests[0].path).toBe('/api/sessions/s1/review-comments');
    expect(requests[0].opts).toEqual({
      method: 'POST',
      body: { file: 'src/a.ts', line: 2, side: 'new', body: 'Please rename this <now>' },
    });
    expect(app._reviewDraft).toBeNull();
    expect(state.comments.some((c) => c.id === 'rc_added')).toBe(true);
    expect(elements.reviewToolbarStatus.textContent).toBe('Review comment added');
  });

  it('keeps the composer focused with its caret across a repaint', () => {
    const { app, elements, document } = loadReviewUi();
    stateOf(app).loaded = true;
    app._reviewOpenComposer('src/a.ts', 2, 'new');
    app._reviewDraft!.body = 'abc';

    document.activeElement = { id: 'reviewComposerInput', selectionStart: 1, selectionEnd: 2 };
    app._reviewPreserveFocus();
    expect(app._reviewDraft!.focus).toBe(true);
    expect((app._reviewDraft as unknown as { caret?: unknown }).caret).toEqual({ start: 1, end: 2 });

    const input = new FakeElement();
    input.value = 'abc';
    elements.reviewComposerInput = input;
    document.activeElement = null;
    app._reviewRestoreFocus(elements.gitStatusBody);
    expect(input.focused).toBe(true);
    expect(input.selectionStart).toBe(1);
    expect(input.selectionEnd).toBe(2);
  });

  it('shows a failed comment inline without dropping the draft', async () => {
    const { app, elements } = loadReviewUi();
    stateOf(app).loaded = true;
    app._reviewOpenComposer('src/a.ts', 2, 'new');
    app._reviewDraft!.body = 'Body';
    recordRequests(app, async () => response(false, 400, { success: false, error: 'Comment body exceeds 4096 bytes' }));

    await app._reviewSubmitComment();
    expect(app._reviewDraft).not.toBeNull();
    expect(app._reviewDraft!.error).toBe('Comment body exceeds 4096 bytes');
    elements.gitStatusBody.innerHTML = '';
    app._reviewRenderDiffContent(elements.gitStatusBody, viewFor());
    expect(elements.gitStatusBody.innerHTML).toContain('Comment body exceeds 4096 bytes');
  });

  it('sends only the selected comment ids, or all unresolved when none is selected', async () => {
    const { app } = loadReviewUi();
    const state = stateOf(app);
    state.comments = [
      comment({ id: 'rc_a' }),
      comment({ id: 'rc_b', line: 3 }),
      comment({ id: 'rc_done', resolved: true }),
    ];
    state.selected = new Set(['rc_a']);
    const requests = recordRequests(app, async () =>
      response(true, 200, { success: true, data: { commentIds: ['rc_a'], sentAt: 5000 } })
    );

    await app.sendReview();
    expect(requests[0].path).toBe('/api/sessions/s1/review/send');
    expect(requests[0].opts).toEqual({ method: 'POST', body: { commentIds: ['rc_a'] } });
    expect(state.comments.find((c) => c.id === 'rc_a')!.sentAt).toBe(5000);
    expect(state.selected.size).toBe(0);

    const requests2 = recordRequests(app, async () =>
      response(true, 200, { success: true, data: { commentIds: ['rc_b'], sentAt: 6000 } })
    );
    await app.sendReview();
    expect(requests2[0].opts).toEqual({ method: 'POST', body: {} });
  });

  it('shows the PR URL on success and the copyable command when gh is missing', async () => {
    const { app, elements } = loadReviewUi();
    stateOf(app).loaded = true;

    recordRequests(app, async () =>
      response(true, 200, {
        success: true,
        data: {
          ok: false,
          reason: 'gh-missing',
          command: 'gh pr create --draft --title "x" --body "y"',
          error: 'The GitHub CLI (gh) is not installed',
        },
      })
    );
    await app.createDraftPr();
    expect(elements.reviewPrResult.innerHTML).toContain('gh pr create --draft');
    expect(elements.reviewPrResult.innerHTML).toContain('Copy command');
    expect(elements.reviewPrResult.innerHTML).toContain('The GitHub CLI (gh) is not installed');

    recordRequests(app, async () =>
      response(true, 200, {
        success: true,
        data: { ok: true, command: 'gh pr create --draft', url: 'https://github.com/o/r/pull/7', number: 7 },
      })
    );
    await app.createDraftPr();
    expect(elements.reviewPrResult.innerHTML).toContain('https://github.com/o/r/pull/7');
    expect(elements.reviewPrResult.innerHTML).toContain('PR #7');
  });

  it('renders each check status and escapes its output tail; running checks disables the button', () => {
    const { app, elements } = loadReviewUi();
    const state = stateOf(app);
    state.checksLoaded = true;
    state.checks = [
      {
        runId: 'run_1',
        status: 'failed',
        checks: [
          {
            id: 'chk_1',
            name: 'test',
            command: 'npm run test',
            status: 'failed',
            exitCode: 1,
            outputTail: '<script>alert(1)</script>',
            startedAt: 1,
          },
          { id: 'chk_2', name: 'lint', command: 'npm run lint', status: 'passed', exitCode: 0, outputTail: '' },
        ],
      },
    ];

    app._renderReviewToolbar();
    const html = elements.reviewChecksResult.innerHTML;
    expect(html).toContain('Checks failed.');
    expect(html).toContain('Check failed');
    expect(html).toContain('Check passed');
    expect(html).toContain('npm run test');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(elements.reviewChecksBtn.disabled).toBe(false);

    state.checks = [{ runId: 'run_2', status: 'running', checks: [] }];
    app._renderReviewToolbar();
    expect(elements.reviewChecksBtn.disabled).toBe(true);
  });

  it('upserts streamed check runs for the active session and leaves the diff/composer alone', () => {
    const { app, elements } = loadReviewUi();
    const state = stateOf(app);
    state.checksLoaded = true;
    state.checksBusy = true;
    state.comments = [comment()];
    app._reviewDraft = {
      sessionId: 's1',
      file: 'src/a.ts',
      line: 2,
      side: 'new',
      body: 'keep me',
      error: '',
      focus: false,
    };
    let panelRepaints = 0;
    app._renderGitStatusPanel = () => {
      panelRepaints += 1;
    };

    const running = {
      runId: 'run_1',
      sessionId: 's1',
      status: 'running',
      startedAt: 100,
      checks: [
        {
          id: 'chk_1',
          name: 'test',
          command: 'npm run test',
          status: 'running',
          exitCode: null,
          startedAt: 100,
          outputTail: '',
        },
      ],
    };
    app._onReviewCheckProgress({ sessionId: 's1', run: running });
    expect(state.checks).toHaveLength(1);
    expect(state.checks[0].status).toBe('running');
    expect(elements.reviewChecksBtn.disabled).toBe(true);
    expect(elements.reviewChecksResult.innerHTML).toContain('Running checks…');

    const done = {
      ...running,
      status: 'passed',
      finishedAt: 200,
      checks: [{ ...running.checks[0], status: 'passed', exitCode: 0 }],
    };
    app._onReviewCheckProgress({ sessionId: 's1', run: done });
    expect(state.checks).toHaveLength(1);
    expect(state.checks[0].status).toBe('passed');
    expect(state.checksBusy).toBe(false);
    expect(elements.reviewChecksBtn.disabled).toBe(false);
    expect(elements.reviewChecksResult.innerHTML).toContain('Checks passed.');
    expect(elements.reviewChecksResult.innerHTML).toContain('Check passed');

    // Another session's run is not shown; comments and the open composer are untouched.
    app._onReviewCheckProgress({ sessionId: 's2', run: { ...done, runId: 'run_2' } });
    expect(state.checks).toHaveLength(1);
    expect(state.comments).toHaveLength(1);
    expect(app._reviewDraft?.body).toBe('keep me');
    expect(panelRepaints).toBe(0);
  });

  it('keeps the streamed final state when the POST response is dropped', async () => {
    const { app } = loadReviewUi();
    const state = stateOf(app);
    state.checksLoaded = true;
    const check = {
      id: 'chk_1',
      name: 'test',
      command: 'npm run test',
      status: 'passed',
      exitCode: 0,
      startedAt: 100,
      finishedAt: 200,
      outputTail: '',
    };
    app._api = async () => {
      app._onReviewCheckProgress({
        sessionId: 's1',
        run: {
          runId: 'run_1',
          sessionId: 's1',
          status: 'running',
          startedAt: 100,
          checks: [{ ...check, status: 'running' }],
        },
      });
      app._onReviewCheckProgress({
        sessionId: 's1',
        run: { runId: 'run_1', sessionId: 's1', status: 'passed', startedAt: 100, finishedAt: 200, checks: [check] },
      });
      return null; // the POST response never arrives
    };

    await app.runReviewChecks();
    expect(state.checks).toHaveLength(1);
    expect(state.checks[0].status).toBe('passed');
    expect(state.checksError).toBeNull();
    expect(state.checksBusy).toBe(false);
  });

  it('runs checks only with explicit consent', async () => {
    const { app } = loadReviewUi();
    const state = stateOf(app);
    state.checksLoaded = true;
    const requests = recordRequests(app, async () =>
      response(true, 200, {
        success: true,
        data: { runId: 'run_1', sessionId: 's1', status: 'passed', startedAt: 1, checks: [] },
      })
    );

    await app.runReviewChecks();
    expect(requests[0].path).toBe('/api/sessions/s1/checks');
    expect(requests[0].opts).toEqual({ method: 'POST', body: { confirm: true } });
    expect(state.checks[0].runId).toBe('run_1');
  });

  it('loads comments, PR and checks when the panel opens', async () => {
    const { app } = loadReviewUi();
    const seen: string[] = [];
    app._apiJson = async (path: string) => {
      seen.push(path);
      if (path.endsWith('/review-comments')) return { comments: [comment()], count: 1, unresolved: 1 };
      if (path.endsWith('/pr')) return { ok: false, reason: 'no-pr', stored: null };
      if (path.endsWith('/checks')) return { runs: [] };
      return null;
    };
    await app.loadReviewPanelState();
    expect(seen.sort()).toEqual(['/api/sessions/s1/checks', '/api/sessions/s1/pr', '/api/sessions/s1/review-comments']);
    expect(stateOf(app).comments).toHaveLength(1);
  });

  it('repairs a missed progress stream from the GET on panel open', async () => {
    const { app, elements } = loadReviewUi();
    const state = stateOf(app);
    state.checksBusy = true; // a dropped POST response left the button disabled
    app._apiJson = async () => ({
      runs: [{ runId: 'run_1', sessionId: 's1', status: 'passed', startedAt: 1, finishedAt: 2, checks: [] }],
    });

    await app.loadReviewChecks();
    expect(state.checks).toHaveLength(1);
    expect(state.checks[0].status).toBe('passed');
    expect(state.checksBusy).toBe(false);
    expect(elements.reviewChecksBtn.disabled).toBe(false);
  });

  it('maps a file under a nested repository back to the session working directory', () => {
    const { app } = loadReviewUi();
    app.sessions = new Map([['s1', { workingDir: '/work/case' }]]);
    expect(app._reviewFileKey('/work/case', 'src/a.ts')).toBe('src/a.ts');
    expect(app._reviewFileKey('/work/case/repo', 'src/a.ts')).toBe('repo/src/a.ts');
    const state = stateOf(app);
    state.loaded = true;
    state.comments = [comment({ file: 'repo/src/a.ts' })];
    expect(app._reviewFileCommentCount({ path: 'src/a.ts' }, { repoRoot: '/work/case/repo' })).toBe(1);
  });
});

describe('review UI i18n', () => {
  const DICT = I18N.replace(/\\'/g, "'").replace(/\\"/g, '"');
  const FROM_MODULE = [...new Set([...MODULE.matchAll(/_reviewT\(\s*'([^']+)'/g)].map((m) => m[1]))];
  const STATIC_KEYS = [
    'Review editor',
    'Hide resolved review comments in the diff',
    'Unresolved only',
    'Send the selected unresolved review comments to the agent',
    'Send review',
    'Create a draft pull request from this session',
    'Draft PR',
    "Run the repository's test, lint, build and typecheck scripts",
    'Run checks',
  ];

  it('finds the runtime keys in the module, not just the test fixture', () => {
    expect(FROM_MODULE.length).toBeGreaterThan(40);
    // The toolbar's two button labels live in index.html, not in a runtime call.
    expect(FROM_MODULE).not.toContain('Send review');
    expect(FROM_MODULE).not.toContain('Run checks');
    expect(FROM_MODULE).toContain('Checks failed.');
    expect(FROM_MODULE).toContain('Comment on new line {line}');
  });

  it('has every static toolbar string in index.html', () => {
    for (const key of STATIC_KEYS) expect(INDEX).toContain(key);
  });

  it('has each key in the dictionary exactly once', () => {
    for (const text of [...FROM_MODULE, ...STATIC_KEYS]) {
      const quoted = DICT.split(`'${text}'`).length + DICT.split(`"${text}"`).length - 2;
      const bare = /^\w+$/.test(text) ? DICT.split(`\n    ${text}: `).length - 1 : 0;
      expect(quoted + bare, text).toBe(1);
    }
  });

  it('translates the toolbar with the real translator and the real page', () => {
    const dom = new JSDOM(INDEX, { runScripts: 'outside-only', url: 'http://localhost/' });
    vm.runInContext(I18N, dom.getInternalVMContext(), { filename: 'i18n.js' });
    const api = (dom.window as unknown as { CodemanI18n: { start(): void; configure(o: object): void } }).CodemanI18n;
    api.start();
    api.configure({ language: 'zh-CN' });
    const doc = dom.window.document;
    expect(doc.getElementById('reviewSendBtn')!.textContent).toBe('发送审查');
    expect(doc.getElementById('reviewChecksBtn')!.textContent).toBe('运行检查');
    expect(doc.querySelector('label.review-filter span')!.textContent).toBe('仅未解决');
    dom.window.close();
  });
});
