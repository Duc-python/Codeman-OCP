/**
 * @fileoverview Workspace Task routes against a REAL temp git repository: create/list/get/patch/
 * start/stop/archive, worktree creation through the existing git helper, sessions through the
 * existing quick-start route, two-writer and archive guards, Docker/remote refusals, ownership.
 * Port: N/A (`app.inject()`).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { createMockRouteContext, safeRmHomeTree, type MockRouteContext } from '../mocks/index.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { ApiErrorCode, httpStatusForErrorCode } from '../../src/types.js';
import { registerSessionRoutes } from '../../src/web/routes/session-routes.js';
import { deliverTaskPreamble, registerTaskRoutes } from '../../src/web/routes/task-routes.js';
import { TaskStore } from '../../src/task-store.js';
import { CASES_DIR } from '../../src/web/route-helpers.js';
import { getDataDir } from '../../src/config/instance.js';
import { userCasesDir } from '../../src/config/multiuser.js';
import { Session } from '../../src/session.js';
import type { WorktreeGitRunner } from '../../src/git-worktrees.js';

const ENV = {
  ...process.env,
  LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: ENV, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# repo\n');
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-q', '-m', 'init');
  return realpathSync(dir);
}

interface Harness {
  app: FastifyInstance;
  ctx: MockRouteContext;
  tasks: TaskStore;
  preamble: ReturnType<typeof vi.fn>;
}

async function harness(
  opts: {
    authUser?: { username: string; role: 'admin' | 'user' };
    git?: WorktreeGitRunner;
    tasks?: TaskStore;
  } = {}
): Promise<Harness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  if (opts.authUser) {
    const authUser = opts.authUser;
    app.addHook('onRequest', async (req) => {
      (req as unknown as { authUser: typeof authUser }).authUser = authUser;
    });
  }
  app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    if (!req.url.startsWith('/api')) return done(null, payload);
    if (payload === null || typeof payload !== 'object') return done(null, payload);
    const p = payload as { success?: unknown; errorCode?: unknown };
    if (p.success === false) {
      if (reply.statusCode === 200 && typeof p.errorCode === 'string') {
        reply.code(httpStatusForErrorCode(p.errorCode as ApiErrorCode));
      }
      return done(null, payload);
    }
    if (p.success === true) return done(null, payload);
    return done(null, { success: true, data: payload });
  });
  const ctx = createMockRouteContext();
  const tasks = opts.tasks ?? new TaskStore({ testMode: true });
  const preamble = vi.fn(async () => true);
  registerSessionRoutes(app, ctx as never);
  registerTaskRoutes(app, ctx as never, {
    tasks,
    git: opts.git,
    deliverPreamble: preamble as never,
  });
  installRouteErrorHandler(app);
  await app.ready();
  return { app, ctx, tasks, preamble };
}

let h: Harness;
let repo: string;

beforeEach(async () => {
  vi.spyOn(Session.prototype, 'startInteractive').mockResolvedValue(undefined);
  vi.spyOn(Session.prototype, 'startShell').mockResolvedValue(undefined);
  repo = makeRepo(join(CASES_DIR, 'taskcase'));
  h = await harness();
});

afterEach(async () => {
  await h.app.close();
  vi.restoreAllMocks();
  delete process.env.CODEMAN_MULTIUSER;
  await rm(join(getDataDir(), 'docker-hosts.json'), { force: true });
  await rm(join(getDataDir(), 'docker-cases.json'), { force: true });
  await rm(join(getDataDir(), 'remote-hosts.json'), { force: true });
  await rm(join(getDataDir(), 'remote-cases.json'), { force: true });
  await rm(join(getDataDir(), 'linked-cases.json'), { force: true });
  safeRmHomeTree(CASES_DIR);
  safeRmHomeTree(join(process.env.HOME ?? '/nonexistent', 'codeman-users'));
});

const create = (payload: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/api/tasks', payload });
const list = (query = '') => h.app.inject({ method: 'GET', url: `/api/tasks${query}` });
const get = (id: string) => h.app.inject({ method: 'GET', url: `/api/tasks/${id}` });
const patch = (id: string, payload: Record<string, unknown>) =>
  h.app.inject({ method: 'PATCH', url: `/api/tasks/${id}`, payload });
const start = (id: string) => h.app.inject({ method: 'POST', url: `/api/tasks/${id}/start` });
const stop = (id: string) => h.app.inject({ method: 'POST', url: `/api/tasks/${id}/stop` });
const archive = (id: string) => h.app.inject({ method: 'POST', url: `/api/tasks/${id}/archive` });

const base = {
  title: 'Fix checkout timeout',
  goal: 'Payments hang on slow networks. Add a 10s timeout with one retry and a regression test.',
  caseName: 'taskcase',
};

describe('task routes: create/list/patch', () => {
  it('creates a backlog task with a resolved repository, lists and patches it', async () => {
    const res = await create(base);
    expect(res.statusCode).toBe(201);
    const task = res.json().data.task;
    expect(task).toMatchObject({
      title: base.title,
      goal: base.goal,
      caseName: 'taskcase',
      repoRoot: repo,
      status: 'backlog',
      branch: '',
      worktreePath: '',
      sessionIds: [],
      checks: [],
    });
    expect(task.id).toMatch(/^tsk_[0-9a-f]{16}$/);
    expect(existsSync(join(repo, '.claude', 'worktrees'))).toBe(false);

    const listed = await list();
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data.tasks).toHaveLength(1);
    expect(listed.json().data.tasks[0].id).toBe(task.id);
    expect((await list('?status=backlog')).json().data.tasks).toHaveLength(1);
    expect((await list('?status=working')).json().data.tasks).toHaveLength(0);
    expect((await list('?caseName=taskcase')).json().data.tasks).toHaveLength(1);
    expect((await list('?caseName=other')).json().data.tasks).toHaveLength(0);

    const detail = await get(task.id);
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data.task.id).toBe(task.id);
    expect(detail.json().data.sessions).toEqual([]);

    const edited = await patch(task.id, {
      title: 'Fix checkout timeout v2',
      goal: 'A tighter goal.',
      definitionOfDone: 'pnpm test:checkout passes',
    });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().data.task).toMatchObject({
      title: 'Fix checkout timeout v2',
      goal: 'A tighter goal.',
      definitionOfDone: 'pnpm test:checkout passes',
    });

    expect((await patch(task.id, { status: 'working' })).json().data.task.status).toBe('working');
    expect((await patch(task.id, { status: 'review' })).json().data.task.status).toBe('review');
    expect((await patch(task.id, { status: 'done' })).json().data.task.status).toBe('done');
  });

  it('rejects illegal transitions, empty patches, archived-by-PATCH and bad input', async () => {
    const task = (await create(base)).json().data.task;
    const illegal = await patch(task.id, { status: 'done' });
    expect(illegal.statusCode).toBe(400);
    expect(illegal.json().error).toContain('cannot move');
    const archived = await patch(task.id, { status: 'archived' });
    expect(archived.statusCode).toBe(400);
    expect(archived.json().error).toContain('archive');
    expect((await patch(task.id, {})).statusCode).toBe(400);
    expect((await patch(task.id, { title: 'x'.repeat(121) })).statusCode).toBe(400);
    expect((await create({ ...base, title: '' })).statusCode).toBe(400);
    expect((await create({ ...base, caseName: '../evil' })).statusCode).toBe(400);
    expect((await create({ ...base, start: 'yes' })).statusCode).toBe(400);
  });
});

describe('task routes: start/stop/archive', () => {
  it('creates the worktree + session on start:true and sends the preamble', async () => {
    const res = await create({ ...base, start: true, cli: 'claude' });
    expect(res.statusCode).toBe(201);
    const data = res.json().data;
    const task = data.task;
    expect(task).toMatchObject({
      status: 'working',
      branch: 'codeman/fix-checkout-timeout',
      worktreePath: join(repo, '.claude', 'worktrees', 'fix-checkout-timeout'),
    });
    expect(data.sessionId).toBeTruthy();
    expect(existsSync(task.worktreePath)).toBe(true);
    const session = h.ctx.sessions.get(data.sessionId) as unknown as { workingDir: string };
    expect(session.workingDir).toBe(task.worktreePath);

    expect(h.preamble).toHaveBeenCalledTimes(1);
    const [preambleSession, preambleText] = h.preamble.mock.calls[0] as [unknown, string];
    expect(preambleSession).toBe(session);
    expect(preambleText).toContain(`TASK ${task.id}: ${base.title}`);
    expect(preambleText).toContain(`Branch: ${task.branch}`);
    expect(preambleText).toContain('Goal: Payments hang');
    expect(Buffer.byteLength(preambleText)).toBeLessThanOrEqual(2 * 1024);

    const detail = await get(task.id);
    expect(detail.json().data.sessions).toEqual([
      expect.objectContaining({ id: data.sessionId, workingDir: task.worktreePath }),
    ]);

    // Starting an already-live task attaches; it does not spawn or re-send the preamble.
    const again = await start(task.id);
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toMatchObject({ sessionId: data.sessionId, attached: true });
    expect(h.preamble).toHaveBeenCalledTimes(1);
  });

  it('starts a backlog task later and stops it without archiving', async () => {
    const task = (await create(base)).json().data.task;
    const started = await start(task.id);
    expect(started.statusCode).toBe(200);
    expect(started.json().data.task.status).toBe('working');
    expect(started.json().data.attached).toBe(false);
    const sessionId = started.json().data.sessionId;
    expect(existsSync(started.json().data.task.worktreePath)).toBe(true);
    expect(h.preamble).toHaveBeenCalledTimes(1);

    const stopped = await stop(task.id);
    expect(stopped.statusCode).toBe(200);
    expect(stopped.json().data).toMatchObject({ stoppedSessionId: sessionId, task: { status: 'review' } });
    expect(h.ctx.cleanupSession).toHaveBeenCalledWith(sessionId, true, 'task_stop');
    // The mock cleanup does not remove the map entry; production does. Simulate it.
    h.ctx.sessions.delete(sessionId);
    expect((await get(task.id)).json().data.task.status).toBe('review');

    const noLive = await stop(task.id);
    expect(noLive.statusCode).toBe(409);
    expect(noLive.json().error).toContain('no live session');
  });

  it('refuses a second live writer in the same worktree', async () => {
    const task = (await create({ ...base, start: true })).json().data.task;
    const sessionId = task.sessionIds[0];
    h.ctx.sessions.delete(sessionId);
    h.ctx.sessions.set('foreign-writer', {
      id: 'foreign-writer',
      name: 'foreign-writer',
      workingDir: task.worktreePath,
      status: 'idle',
      remote: undefined,
    } as never);
    const res = await start(task.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('already has a live session');
  });

  it('archives only after the session is gone and the worktree is clean; keeps the record and branch', async () => {
    const task = (await create({ ...base, start: true })).json().data.task;
    const wtPath = task.worktreePath;
    const sessionId = task.sessionIds[0];

    const live = await archive(task.id);
    expect(live.statusCode).toBe(409);
    expect(live.json().error).toContain('live session');
    expect(existsSync(wtPath)).toBe(true);

    h.ctx.sessions.delete(sessionId);
    writeFileSync(join(wtPath, 'wip.txt'), 'work');
    const dirty = await archive(task.id);
    expect(dirty.statusCode).toBe(409);
    expect(dirty.json().error).toContain('modified or untracked files');
    expect(existsSync(join(wtPath, 'wip.txt'))).toBe(true);

    await rm(join(wtPath, 'wip.txt'));
    const archived = await archive(task.id);
    expect(archived.statusCode).toBe(200);
    expect(archived.json().data.task.status).toBe('archived');
    expect(archived.json().data.task.archivedAt).toBeTypeOf('number');
    expect(archived.json().data.removed).toMatchObject({ name: 'fix-checkout-timeout', branchDeleted: false });
    expect(existsSync(wtPath)).toBe(false);
    expect(git(repo, 'branch', '--list', task.branch)).toContain(task.branch);

    // Idempotent archive and no start after archive.
    expect((await archive(task.id)).statusCode).toBe(200);
    expect((await start(task.id)).statusCode).toBe(409);
    expect((await get(task.id)).json().data.task.status).toBe('archived');
  });

  it('archives a backlog task with no worktree', async () => {
    const task = (await create(base)).json().data.task;
    const archived = await archive(task.id);
    expect(archived.statusCode).toBe(200);
    expect(archived.json().data).toMatchObject({ task: { status: 'archived' }, removed: null });
  });

  it('refuses to start a done task', async () => {
    const task = (await create(base)).json().data.task;
    await patch(task.id, { status: 'working' });
    await patch(task.id, { status: 'review' });
    await patch(task.id, { status: 'done' });
    const res = await start(task.id);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('done');
  });

  it('uses an explicit worktree name and reports a duplicate', async () => {
    const first = await create({ ...base, start: true, worktreeName: 'my-task' });
    expect(first.statusCode).toBe(201);
    expect(first.json().data.task).toMatchObject({
      branch: 'codeman/my-task',
      worktreePath: join(repo, '.claude', 'worktrees', 'my-task'),
    });
    h.ctx.sessions.delete(first.json().data.task.sessionIds[0]);
    const second = await create({ ...base, start: true, worktreeName: 'my-task' });
    expect(second.statusCode).toBe(409);
    expect(second.json().error).toContain('already exists');
  });
});

describe('task routes: case refusals', () => {
  it('refuses Docker and remote cases before git, and a local folder that is a Docker workspace', async () => {
    let spawned = 0;
    const spy: WorktreeGitRunner = async () => {
      spawned++;
      return { code: 0, stdout: '', stderr: '', timedOut: false };
    };
    await h.app.close();
    h = await harness({ git: spy });
    await mkdir(getDataDir(), { recursive: true });
    await writeFile(
      join(getDataDir(), 'docker-hosts.json'),
      JSON.stringify([{ id: 'd1', label: 'box', image: 'codeman/agent:base' }])
    );
    await writeFile(
      join(getDataDir(), 'docker-cases.json'),
      JSON.stringify([{ name: 'dockcase', type: 'docker', hostId: 'd1', hostWorkspacePath: repo }])
    );
    await writeFile(
      join(getDataDir(), 'remote-hosts.json'),
      JSON.stringify([{ id: 'r1', label: 'far', host: 'far.example', username: 'u' }])
    );
    await writeFile(
      join(getDataDir(), 'remote-cases.json'),
      JSON.stringify([{ name: 'farcase', type: 'remote', hostId: 'r1', remotePath: '/srv/repo' }])
    );

    for (const caseName of ['dockcase', 'farcase', 'taskcase']) {
      const res = await create({ ...base, caseName });
      expect(res.statusCode, caseName).toBe(400);
      expect(res.json().error).toMatch(/Docker|remote/);
    }
    expect(spawned).toBe(0);
  });

  it('answers 404 for a missing case and 400 for a folder that is not a repository', async () => {
    expect((await create({ ...base, caseName: 'nosuchcase' })).statusCode).toBe(404);
    mkdirSync(join(CASES_DIR, 'plain'), { recursive: true });
    const res = await create({ ...base, caseName: 'plain' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('not a git repository');
  });
});

describe('task routes: multi-user ownership', () => {
  it('filters lists and refuses another user’s task', async () => {
    process.env.CODEMAN_MULTIUSER = '1';
    const tasks = new TaskStore({ testMode: true });
    makeRepo(join(userCasesDir('alice'), 'alicecase'));
    makeRepo(join(userCasesDir('bob'), 'bobcase'));

    await h.app.close();
    h = await harness({ authUser: { username: 'bob', role: 'user' }, tasks });
    const made = await create({ ...base, caseName: 'bobcase' });
    expect(made.statusCode).toBe(201);
    const task = made.json().data.task;
    expect(task.owner).toBe('bob');
    expect((await list()).json().data.tasks).toHaveLength(1);
    expect((await list('?caseName=bobcase')).json().data.tasks).toHaveLength(1);

    await h.app.close();
    h = await harness({ authUser: { username: 'alice', role: 'user' }, tasks });
    expect((await list()).json().data.tasks).toEqual([]);
    expect((await get(task.id)).statusCode).toBe(404);
    expect((await patch(task.id, { title: 'stolen' })).statusCode).toBe(404);
    expect((await start(task.id)).statusCode).toBe(404);
    expect((await archive(task.id)).statusCode).toBe(404);
    // Alice's own case space is separate.
    expect((await create({ ...base, caseName: 'alicecase' })).statusCode).toBe(201);
    expect((await list()).json().data.tasks).toHaveLength(1);

    await h.app.close();
    h = await harness({ authUser: { username: 'root', role: 'admin' }, tasks });
    const adminList = (await list()).json().data.tasks;
    expect(adminList.map((item: { owner?: string }) => item.owner).sort()).toEqual(['alice', 'bob']);
    expect((await get(task.id)).statusCode).toBe(200);

    // The recorded repoRoot (not the case name in the admin's own space) lets an admin start
    // and archive another user's task.
    const adminStart = await start(task.id);
    expect(adminStart.statusCode).toBe(200);
    const adminSessionId = adminStart.json().data.sessionId;
    expect(h.ctx.sessions.get(adminSessionId)).toBeTruthy();
    h.ctx.sessions.delete(adminSessionId);
    const adminArchive = await archive(task.id);
    expect(adminArchive.statusCode).toBe(200);
    expect(adminArchive.json().data.task.status).toBe('archived');
  });
});

describe('task preamble delivery', () => {
  it('pastes the preamble and presses Enter through the mux', async () => {
    const target = {
      getTerminalBuffer: () => '❯ ready',
      isIdle: () => true,
      writeViaMux: vi.fn(async () => true),
      write: vi.fn(() => true),
    };
    const ok = await deliverTaskPreamble(target as never, 'TASK tsk_1: hello', {
      settleMs: 0,
      wait: async () => {},
    });
    expect(ok).toBe(true);
    expect(target.writeViaMux).toHaveBeenCalledWith('TASK tsk_1: hello\r');
    expect(target.write).not.toHaveBeenCalled();
  });

  it('falls back to a direct write + separate Enter', async () => {
    const target = {
      getTerminalBuffer: () => '❯ ready',
      isIdle: () => true,
      writeViaMux: vi.fn(async () => false),
      write: vi.fn(() => true),
    };
    const ok = await deliverTaskPreamble(target as never, 'TASK tsk_1: hello', {
      settleMs: 0,
      wait: async () => {},
    });
    expect(ok).toBe(true);
    expect(target.write).toHaveBeenNthCalledWith(1, 'TASK tsk_1: hello');
    expect(target.write).toHaveBeenNthCalledWith(2, '\r');
  });
});
