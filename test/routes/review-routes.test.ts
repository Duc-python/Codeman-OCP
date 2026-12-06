/**
 * @fileoverview Review routes: comments CRUD, send-to-agent, draft PR and checks.
 *
 * Comments and send run against the shared route harness and a MockSession. The PR tests execute a
 * fake `gh` executable on PATH (success, failure, missing, view) and assert the argv array, so shell
 * interpolation of user text would fail the test. Checks use real child processes with short
 * timeouts and a cancel route.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRouteTestHarness } from './_route-test-utils.js';
import { registerReviewRoutes, type ReviewRouteDeps } from '../../src/web/routes/review-routes.js';
import { ReviewCommentsStore } from '../../src/review-comments.js';
import { PrStateStore } from '../../src/review-pr.js';
import { CheckRunner, type CheckRun } from '../../src/review-checks.js';

const SESSION = 'test-session-1';
const base = `/api/sessions/${SESSION}`;
const originalPath = process.env.PATH;
const GH_ENV = [
  'GH_ARGS_LOG',
  'GH_AUTH_EXIT',
  'GH_CREATE_EXIT',
  'GH_CREATE_STDERR',
  'GH_VIEW_JSON',
  'GH_VIEW_EXIT',
  'GH_VIEW_NO_PR',
];

let dir = '';
let tempDirs: string[] = [];

async function setup(deps: Partial<ReviewRouteDeps> = {}, authUser?: { username: string; role: 'admin' | 'user' }) {
  const comments = deps.comments ?? new ReviewCommentsStore(null);
  const prState = deps.prState ?? new PrStateStore(null);
  const h = await createRouteTestHarness(
    (app, ctx) =>
      registerReviewRoutes(app, ctx, {
        ...deps,
        comments,
        prState,
        checks: deps.checks ?? new CheckRunner(),
      }),
    authUser ? { authUser } : undefined
  );
  (h.ctx._session as unknown as { workingDir: string }).workingDir = dir;
  return { ...h, comments, prState };
}

/** A fake gh that logs its create argv and answers auth/create/view from env vars. */
function installFakeGh(env: Record<string, string> = {}): { argsLog: string } {
  const bin = mkdtempSync(join(tmpdir(), 'fake-gh-'));
  tempDirs.push(bin);
  const argsLog = join(bin, 'args.log');
  const script = [
    '#!/usr/bin/env bash',
    'set -u',
    'if [[ "${1:-}" == "auth" && "${2:-}" == "status" ]]; then',
    '  exit "${GH_AUTH_EXIT:-0}"',
    'fi',
    'if [[ "${1:-}" == "pr" && "${2:-}" == "create" ]]; then',
    '  printf "%s\\n" "$@" > "$GH_ARGS_LOG"',
    '  if [[ -n "${GH_CREATE_STDERR:-}" ]]; then echo "$GH_CREATE_STDERR" >&2; fi',
    '  if [[ "${GH_CREATE_EXIT:-0}" == "0" ]]; then echo "https://github.com/acme/repo/pull/42"; fi',
    '  exit "${GH_CREATE_EXIT:-0}"',
    'fi',
    'if [[ "${1:-}" == "pr" && "${2:-}" == "view" ]]; then',
    '  if [[ -n "${GH_VIEW_NO_PR:-}" ]]; then echo "no pull requests found for branch feat/x" >&2; exit 1; fi',
    `  if [[ -n "\${GH_VIEW_JSON:-}" ]]; then echo "$GH_VIEW_JSON"; else echo '{"state":"OPEN","mergeable":"MERGEABLE","statusCheckRollup":[],"url":"https://github.com/acme/repo/pull/42","number":42,"title":"Review"}'; fi`,
    '  exit "${GH_VIEW_EXIT:-0}"',
    'fi',
    'exit 1',
  ].join('\n');
  writeFileSync(join(bin, 'gh'), script, { mode: 0o755 });
  process.env.PATH = `${bin}:${originalPath ?? ''}`;
  process.env.GH_ARGS_LOG = argsLog;
  Object.assign(process.env, env);
  return { argsLog };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'review-routes-'));
});
afterEach(() => {
  process.env.PATH = originalPath;
  for (const key of GH_ENV) delete process.env[key];
  delete process.env.CODEMAN_MULTIUSER;
  rmSync(dir, { recursive: true, force: true });
  for (const temp of tempDirs) rmSync(temp, { recursive: true, force: true });
  tempDirs = [];
});

describe('review comments', () => {
  it('creates, lists, patches and deletes a comment, normalizing the file path', async () => {
    const { app } = await setup();
    const created = await app.inject({
      method: 'POST',
      url: `${base}/review-comments`,
      payload: { file: './src/a.ts', line: 12, side: 'new', body: 'Use an idempotency key.' },
    });
    expect(created.statusCode).toBe(200);
    const comment = created.json().data;
    expect(comment).toMatchObject({ sessionId: SESSION, file: 'src/a.ts', line: 12, side: 'new', resolved: false });

    const list = await app.inject({ method: 'GET', url: `${base}/review-comments` });
    expect(list.json().data).toMatchObject({ count: 1, unresolved: 1 });
    expect(list.json().data.comments[0].id).toBe(comment.id);

    const patched = await app.inject({
      method: 'PATCH',
      url: `${base}/review-comments/${comment.id}`,
      payload: { resolved: true, body: 'Still needed' },
    });
    expect(patched.json().data).toMatchObject({ resolved: true, body: 'Still needed' });

    const del = await app.inject({ method: 'DELETE', url: `${base}/review-comments/${comment.id}` });
    expect(del.json().data).toEqual({ deleted: true, id: comment.id });
    expect((await app.inject({ method: 'GET', url: `${base}/review-comments` })).json().data.count).toBe(0);
  });

  it.each([
    ['parent escape', '../secret.ts'],
    ['absolute path', '/etc/passwd'],
  ])('refuses a file outside the workspace (%s)', async (_name, file) => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: `${base}/review-comments`,
      payload: { file, line: 1, body: 'nope' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().success).toBe(false);
  });

  it('refuses a non-positive line and an empty body', async () => {
    const { app } = await setup();
    const line = await app.inject({
      method: 'POST',
      url: `${base}/review-comments`,
      payload: { file: 'a.ts', line: 0, body: 'x' },
    });
    expect(line.statusCode).toBe(400);
    const body = await app.inject({
      method: 'POST',
      url: `${base}/review-comments`,
      payload: { file: 'a.ts', line: 1, body: '' },
    });
    expect(body.statusCode).toBe(400);
  });

  it('404s an unknown comment id for patch and delete', async () => {
    const { app } = await setup();
    expect(
      (await app.inject({ method: 'PATCH', url: `${base}/review-comments/rc_nope`, payload: { resolved: true } }))
        .statusCode
    ).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `${base}/review-comments/rc_nope` })).statusCode).toBe(404);
  });

  it('multi-user: another user’s session is a 404', async () => {
    process.env.CODEMAN_MULTIUSER = '1';
    const { app, ctx } = await setup({}, { username: 'bob', role: 'user' });
    (ctx._session as unknown as { owner: string }).owner = 'alice';
    const res = await app.inject({ method: 'GET', url: `${base}/review-comments` });
    expect(res.statusCode).toBe(404);
  });
});

describe('send review to agent', () => {
  const add = async (app: Awaited<ReturnType<typeof setup>>['app'], file: string, line: number, body: string) => {
    const res = await app.inject({
      method: 'POST',
      url: `${base}/review-comments`,
      payload: { file, line, body, side: file.endsWith('.test.ts') ? 'old' : 'new' },
    });
    return res.json().data as { id: string };
  };

  it('sends one focused prompt with every unresolved comment, marks them sent, and calls the sender once', async () => {
    const sender = vi.fn(async () => true);
    const { app, comments } = await setup({ sendInput: sender });
    const first = await add(app, 'src/checkout.ts', 42, 'Use an idempotency key.\nThanks.');
    const second = await add(app, 'src/checkout.test.ts', 18, 'Add a 30s timeout case.');

    const res = await app.inject({
      method: 'POST',
      url: `${base}/review/send`,
      payload: { goal: 'Fix checkout retries' },
    });
    expect(res.statusCode).toBe(200);
    expect(sender).toHaveBeenCalledTimes(1);
    const [sessionArg, prompt] = sender.mock.calls[0] as unknown as [unknown, string];
    expect((sessionArg as { id: string }).id).toBe(SESSION);
    expect(prompt).toBe(
      [
        'Review comments on session test-ses:',
        '',
        'Task goal: Fix checkout retries',
        '- src/checkout.ts:42 (new): Use an idempotency key. Thanks.',
        '- src/checkout.test.ts:18 (old): Add a 30s timeout case.',
        '',
        'Fix these, run the relevant checks, then report back.',
      ].join('\n')
    );
    expect(res.json().data.commentIds).toEqual([first.id, second.id]);
    expect(comments.list(SESSION).every((c) => c.sentAt !== undefined)).toBe(true);
  });

  it('delivers through the mux exactly once when no sender is injected', async () => {
    const { app, ctx } = await setup();
    await add(app, 'src/a.ts', 3, 'One note');
    const session = ctx._session as unknown as { writeBuffer: string[] };
    const res = await app.inject({ method: 'POST', url: `${base}/review/send`, payload: {} });
    expect(res.statusCode).toBe(200);
    expect(session.writeBuffer).toHaveLength(1);
    expect(session.writeBuffer[0]).toContain('Review comments on session test-ses:');
    expect(session.writeBuffer[0]).toContain('- src/a.ts:3 (new): One note');
  });

  it('sends only the requested ids, defaulting to unresolved ones', async () => {
    const sender = vi.fn(async () => true);
    const { app } = await setup({ sendInput: sender });
    const first = await add(app, 'a.ts', 1, 'First');
    const second = await add(app, 'b.ts', 2, 'Second');
    await app.inject({ method: 'PATCH', url: `${base}/review-comments/${second.id}`, payload: { resolved: true } });

    const res = await app.inject({
      method: 'POST',
      url: `${base}/review/send`,
      payload: { commentIds: [first.id] },
    });
    expect(res.json().data.commentIds).toEqual([first.id]);
    expect(sender).toHaveBeenCalledTimes(1);

    // Sending does not resolve a comment by itself; resolve both, then the default set is empty.
    await app.inject({ method: 'PATCH', url: `${base}/review-comments/${first.id}`, payload: { resolved: true } });
    const onlyResolved = await app.inject({ method: 'POST', url: `${base}/review/send`, payload: {} });
    expect(onlyResolved.statusCode).toBe(400);
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it('refuses an unknown id, an empty review, and a failed delivery without marking anything sent', async () => {
    const sender = vi.fn(async () => false);
    const { app, comments } = await setup({ sendInput: sender });

    const empty = await app.inject({ method: 'POST', url: `${base}/review/send`, payload: {} });
    expect(empty.statusCode).toBe(400);

    const c = await add(app, 'a.ts', 1, 'Note');
    const unknown = await app.inject({
      method: 'POST',
      url: `${base}/review/send`,
      payload: { commentIds: [c.id, 'rc_missing'] },
    });
    expect(unknown.statusCode).toBe(404);

    const failed = await app.inject({ method: 'POST', url: `${base}/review/send`, payload: {} });
    expect(failed.statusCode).toBe(500);
    expect(sender).toHaveBeenCalledTimes(1);
    expect(comments.list(SESSION)[0].sentAt).toBeUndefined();
  });

  it('treats a throwing sender as a failed delivery, not a sent review', async () => {
    const sender = vi.fn(async () => {
      throw new Error('mux exploded');
    });
    const { app, comments } = await setup({ sendInput: sender });
    await add(app, 'a.ts', 1, 'Note');
    const res = await app.inject({ method: 'POST', url: `${base}/review/send`, payload: {} });
    expect(res.statusCode).toBe(500);
    expect(comments.list(SESSION)[0].sentAt).toBeUndefined();
  });
});

describe('draft PR', () => {
  it('creates a draft PR with an argv array (no shell interpolation), stores it, and reads it back', async () => {
    const { argsLog } = installFakeGh();
    const prStatePath = join(dir, 'review-pr-state.json');
    const { app } = await setup({ prState: new PrStateStore(prStatePath) });
    const marker = join(dir, 'pwned');
    const title = 'Fix "quotes" $HOME';
    const body = `Body with $(touch ${marker})`;

    const res = await app.inject({
      method: 'POST',
      url: `${base}/pr`,
      payload: { title, body, base: 'main', head: 'feat/review-pr' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({
      ok: true,
      url: 'https://github.com/acme/repo/pull/42',
      number: 42,
    });
    const args = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(args.slice(0, 2)).toEqual(['pr', 'create']);
    expect(args).toContain('--draft');
    expect(args[args.indexOf('--title') + 1]).toBe(title);
    expect(args[args.indexOf('--body') + 1]).toBe(body);
    expect(args[args.indexOf('--base') + 1]).toBe('main');
    expect(args[args.indexOf('--head') + 1]).toBe('feat/review-pr');
    expect(existsSync(marker)).toBe(false);

    expect(JSON.parse(readFileSync(prStatePath, 'utf8')).prs[SESSION]).toMatchObject({
      url: 'https://github.com/acme/repo/pull/42',
      number: 42,
      draft: true,
    });
    if (process.platform !== 'win32') expect(statSync(prStatePath).mode & 0o777).toBe(0o600);

    const view = await app.inject({ method: 'GET', url: `${base}/pr` });
    expect(view.json().data).toMatchObject({
      ok: true,
      pr: { state: 'OPEN', mergeable: 'MERGEABLE', number: 42 },
      stored: { url: 'https://github.com/acme/repo/pull/42', draft: true },
    });
  });

  it('defaults to a draft with a session-scoped title', async () => {
    const { argsLog } = installFakeGh();
    const { app } = await setup();
    await app.inject({ method: 'POST', url: `${base}/pr`, payload: {} });
    const args = readFileSync(argsLog, 'utf8').trimEnd().split('\n');
    expect(args).toContain('--draft');
    expect(args[args.indexOf('--title') + 1]).toBe('Codeman review: test-ses');
  });

  it('returns a copyable command when gh is missing', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'no-gh-'));
    tempDirs.push(empty);
    process.env.PATH = empty;
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: `${base}/pr`, payload: { title: 'Fix it' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ ok: false, reason: 'gh-missing' });
    expect(res.json().data.command).toContain('gh pr create');
    expect(res.json().data.command).toContain('--draft');
  });

  it('answers not-authenticated and gh-failed without throwing', async () => {
    installFakeGh({ GH_AUTH_EXIT: '1' });
    const { app } = await setup();
    const unauth = await app.inject({ method: 'POST', url: `${base}/pr`, payload: {} });
    expect(unauth.json().data).toMatchObject({ ok: false, reason: 'gh-not-authenticated' });

    process.env.GH_AUTH_EXIT = '0';
    process.env.GH_CREATE_EXIT = '1';
    process.env.GH_CREATE_STDERR = 'no commits between main and feat/x';
    const failed = await app.inject({ method: 'POST', url: `${base}/pr`, payload: {} });
    expect(failed.json().data).toMatchObject({ ok: false, reason: 'gh-failed' });
    expect(failed.json().data.error).toContain('no commits between');
  });

  it('reports no-pr from gh pr view and still returns the stored last PR', async () => {
    installFakeGh({ GH_VIEW_NO_PR: '1' });
    const { app } = await setup();
    const view = await app.inject({ method: 'GET', url: `${base}/pr` });
    const data = view.json().data;
    expect(data).toMatchObject({ ok: false, reason: 'no-pr' });
    expect(data.stored).toBeNull();
  });

  it('refuses a bad branch name before running gh', async () => {
    const { argsLog } = installFakeGh();
    const { app } = await setup();
    for (const baseName of ['--upload-pack=evil', 'feat/../main', 'feat with space']) {
      const res = await app.inject({ method: 'POST', url: `${base}/pr`, payload: { base: baseName } });
      expect(res.statusCode).toBe(400);
    }
    expect(() => readFileSync(argsLog, 'utf8')).toThrow();
  });

  it('refuses a Docker session', async () => {
    installFakeGh();
    const { app, ctx } = await setup();
    (ctx._session as unknown as { docker: unknown }).docker = { container: 'c' };
    const res = await app.inject({ method: 'POST', url: `${base}/pr`, payload: {} });
    expect(res.statusCode).toBe(400);
  });
});

describe('checks', () => {
  const nodeCommand = (script: string): string => `"${process.execPath}" -e ${JSON.stringify(script)}`;

  it('runs checks sequentially and captures pass/fail with an output tail', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: `${base}/checks`,
      payload: {
        confirm: true,
        commands: [
          { name: 'unit', command: nodeCommand('console.log("unit-ok")') },
          {
            name: 'lint',
            command: nodeCommand('console.log("lint-ok"); console.error("lint-explained"); process.exit(3)'),
          },
        ],
      },
    });
    expect(res.statusCode).toBe(200);
    const run = res.json().data;
    expect(run.status).toBe('failed');
    expect(
      run.checks.map((c: { name: string; status: string; exitCode: number | null }) => [c.name, c.status, c.exitCode])
    ).toEqual([
      ['unit', 'passed', 0],
      ['lint', 'failed', 3],
    ]);
    expect(run.checks[1].outputTail).toContain('lint-explained');
  });

  it('forwards cloned progress snapshots and still returns the final run', async () => {
    const seen: Array<{ sessionId: string; run: CheckRun }> = [];
    const { app } = await setup({
      onCheckProgress: (sessionId, run) => seen.push({ sessionId, run }),
    });
    const res = await app.inject({
      method: 'POST',
      url: `${base}/checks`,
      payload: {
        confirm: true,
        commands: [{ name: 'unit', command: nodeCommand('console.log("unit-ok")') }],
      },
    });

    expect(res.statusCode).toBe(200);
    const run = res.json().data;
    expect(seen.length).toBeGreaterThanOrEqual(4);
    expect(seen.every((entry) => entry.sessionId === SESSION)).toBe(true);
    expect(seen[0].run).toMatchObject({ status: 'running', checks: [] });
    expect(seen.at(-1)!.run).toEqual(run);
    // The bus is not owner-scoped: the payload carries no working-directory path.
    expect(JSON.stringify(seen)).not.toContain(dir);
    // The POST contract is unchanged for callers that wait.
    expect(res.json()).toMatchObject({ success: true, data: run });
  });

  it('times out a check and kills it', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: `${base}/checks`,
      payload: {
        confirm: true,
        timeoutMs: 300,
        commands: [{ name: 'slow', command: nodeCommand('setTimeout(() => {}, 5000)') }],
      },
    });
    const run = res.json().data;
    expect(run.checks[0].status).toBe('timeout');
    expect(run.checks[0].finishedAt).toBeTypeOf('number');
  });

  it('cancels the running batch and marks it cancelled', async () => {
    const { app } = await setup();
    const pending = app.inject({
      method: 'POST',
      url: `${base}/checks`,
      payload: {
        confirm: true,
        commands: [
          { name: 'slow', command: nodeCommand('setTimeout(() => {}, 5000)') },
          { name: 'after', command: nodeCommand('process.exit(0)') },
        ],
      },
    });
    let running: { runId: string } | undefined;
    for (let i = 0; i < 100 && !running; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const list = await app.inject({ method: 'GET', url: `${base}/checks` });
      running = list.json().data.runs.find((run: { status: string }) => run.status === 'running');
    }
    expect(running).toBeDefined();
    const cancelled = await app.inject({ method: 'DELETE', url: `${base}/checks/${running!.runId}` });
    expect(cancelled.statusCode).toBe(200);
    const run = (await pending).json().data;
    expect(run.status).toBe('cancelled');
    expect(run.checks[0].status).toBe('cancelled');
    expect(run.checks[1].status).toBe('cancelled');
  });

  it('requires confirm: true, and auto-detects package.json scripts only with that consent', async () => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
    const { app } = await setup();

    const unconfirmed = await app.inject({
      method: 'POST',
      url: `${base}/checks`,
      payload: { commands: [{ name: 'x', command: 'true' }] },
    });
    expect(unconfirmed.statusCode).toBe(400);

    const auto = await app.inject({ method: 'POST', url: `${base}/checks`, payload: { confirm: true } });
    expect(auto.statusCode).toBe(200);
    expect(auto.json().data.checks).toHaveLength(1);
    expect(auto.json().data.checks[0]).toMatchObject({ name: 'test', status: 'passed' });
  });

  it('refuses a Docker session and an unknown cancel id', async () => {
    const { app, ctx } = await setup();
    (ctx._session as unknown as { docker: unknown }).docker = { container: 'c' };
    const res = await app.inject({
      method: 'POST',
      url: `${base}/checks`,
      payload: { confirm: true, commands: [{ name: 'x', command: 'true' }] },
    });
    expect(res.statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `${base}/checks/chk_nope` })).statusCode).toBe(404);
  });
});
