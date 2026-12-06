/**
 * @fileoverview Workspace Task routes.
 *
 *   GET    /api/tasks                 list (status/case filters, owner-aware)
 *   POST   /api/tasks                 create a task; `start: true` creates its worktree + session
 *   GET    /api/tasks/:id             task detail plus its known sessions
 *   PATCH  /api/tasks/:id             title/goal/status/definitionOfDone, legal transitions only
 *   POST   /api/tasks/:id/start       create/attach the task's session in its worktree
 *   POST   /api/tasks/:id/stop        stop the live session without archiving
 *   POST   /api/tasks/:id/archive     remove the worktree safely, keep the record
 *
 * Case resolution is the worktree routes' resolution (local only; Docker/remote refused with a
 * clear 400; linked-case admin rules; the caller's case space). Worktrees are created through
 * `createCaseWorktree()` and sessions through the EXISTING `POST /api/sessions` create route (an
 * in-process inject, forwarding the caller's auth headers) — never a second git or spawn path.
 * One live writer per task/worktree is enforced here.
 *
 * @module web/routes/task-routes
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ApiErrorCode,
  createErrorResponse,
  httpStatusForErrorCode,
  type ApiResponse,
  type SessionMode,
} from '../../types.js';
import { defaultAgentMode } from '../../opencode-only.js';
import { TaskStore, TaskValidationError } from '../../task-store.js';
import {
  taskBranch,
  taskDefinitionOfDoneError,
  taskGoalError,
  taskPreamble,
  taskSlug,
  taskTitleError,
  type Task,
  type TaskStatus,
} from '../../tasks.js';
import {
  createCaseWorktree,
  isPathWithin,
  managedWorktreeName,
  removeCaseWorktree,
  resolveCaseRepository,
  resolveManagedWorktree,
  worktreeBaseError,
  type CaseRepository,
  type CreatedWorktree,
  type RemovedWorktree,
  type WorktreeFailure,
  type WorktreeGitRunner,
} from '../../git-worktrees.js';
import { defaultDockerWorkspaces, registryAgentSkillDirs, resolveLocalCaseFolder } from './worktree-routes.js';
import { CreateTaskSchema, TaskListQuerySchema, UpdateTaskSchema } from '../schemas.js';
import { canAccessOwned, getAuthUser, ownerFor, parseBody } from '../route-helpers.js';
import type { SessionPort } from '../ports/index.js';
import { cliTakesSessionModel, type Session } from '../../session.js';

type Fail = ApiResponse<never>;

export interface TaskRouteDeps {
  tasks: TaskStore;
  git?: WorktreeGitRunner;
  dockerWorkspaces?: () => Promise<string[]>;
  /** Test seam for the first-prompt delivery; the default waits for the CLI then writes. */
  deliverPreamble?: (session: Session, text: string) => Promise<boolean>;
}

interface CreateSessionResponse {
  success?: boolean;
  data?: { session?: { id?: string } };
  error?: string;
}

const TASK_SESSION_NAME_MAX = 128;

function failWith(reply: FastifyReply, code: ApiErrorCode, message: string): Fail {
  reply.code(httpStatusForErrorCode(code));
  return createErrorResponse(code, message);
}

function failFrom(reply: FastifyReply, failure: WorktreeFailure): Fail {
  return failWith(reply, ApiErrorCode[failure.code], failure.message);
}

function apiCodeForStatus(status: number): ApiErrorCode {
  if (status === 403) return ApiErrorCode.FORBIDDEN;
  if (status === 404) return ApiErrorCode.NOT_FOUND;
  if (status === 409) return ApiErrorCode.CONFLICT;
  if (status >= 400 && status < 500) return ApiErrorCode.INVALID_INPUT;
  if (status === 503) return ApiErrorCode.SESSION_BUSY;
  return ApiErrorCode.OPERATION_FAILED;
}

function apiCodeOf(fail: Fail): ApiErrorCode {
  return fail.success === false ? fail.errorCode : ApiErrorCode.OPERATION_FAILED;
}

function isLiveSession(session: Session): boolean {
  return session.status !== 'stopped' && session.status !== 'error';
}

/** Every live local session whose folder is at or inside `worktreePath` (all owners). */
function liveSessionsIn(ctx: SessionPort, worktreePath: string): Session[] {
  const out: Session[] = [];
  for (const session of ctx.sessions.values()) {
    if (!isLiveSession(session) || session.remote || !session.workingDir || !session.workingDir.startsWith('/'))
      continue;
    if (isPathWithin(session.workingDir, worktreePath)) out.push(session);
  }
  return out;
}

/** The task's most recent live session, or undefined. */
function findLiveTaskSession(ctx: SessionPort, task: Task): Session | undefined {
  for (let index = task.sessionIds.length - 1; index >= 0; index--) {
    const session = ctx.sessions.get(task.sessionIds[index]);
    if (session && isLiveSession(session)) return session;
  }
  return undefined;
}

function taskSessionName(task: Task): string {
  return `task: ${task.title}`.slice(0, TASK_SESSION_NAME_MAX);
}

function lookupTask(
  deps: TaskRouteDeps,
  req: FastifyRequest,
  reply: FastifyReply,
  id: string
): { ok: true; task: Task } | { ok: false; fail: Fail } {
  const task = deps.tasks.get(id);
  if (!task || !canAccessOwned(getAuthUser(req), task.owner)) {
    return { ok: false, fail: failWith(reply, ApiErrorCode.NOT_FOUND, 'Task not found') };
  }
  return { ok: true, task };
}

/**
 * The LOCAL repository at a task's recorded root, or the refusal already rendered. Using the
 * recorded real path (not the case name) means an admin can start/archive another user's task,
 * and a case rename cannot silently point the operation at a different repository.
 */
async function resolveRepoAt(
  repoRoot: string,
  reply: FastifyReply,
  deps: TaskRouteDeps
): Promise<{ ok: true; repo: CaseRepository; dockerRoots: string[] } | { ok: false; fail: Fail }> {
  const dockerRoots = await (deps.dockerWorkspaces ?? defaultDockerWorkspaces)();
  const repo = await resolveCaseRepository(repoRoot, { git: deps.git, dockerWorkspaces: dockerRoots });
  if (!repo.ok) return { ok: false, fail: failFrom(reply, repo) };
  return { ok: true, repo: repo.repo, dockerRoots };
}

/**
 * Create the task's managed worktree. Auto names retry with a numeric suffix when the title slug
 * (or its branch) is already taken; an explicit `worktreeName` is used once and its refusal is
 * reported as-is.
 */
async function createWorktreeForTask(
  task: Task,
  repo: CaseRepository,
  deps: TaskRouteDeps,
  requestedName?: string
): Promise<{ ok: true; worktree: CreatedWorktree } | { ok: false; failure: WorktreeFailure }> {
  const base = task.baseBranch || 'HEAD';
  const baseError = worktreeBaseError(base);
  if (baseError) {
    return { ok: false, failure: { ok: false, code: 'INVALID_INPUT', message: baseError } };
  }

  const candidates: string[] = [];
  if (requestedName) {
    candidates.push(requestedName);
  } else {
    const slug = taskSlug(task.title, task.id);
    candidates.push(slug);
    for (let suffix = 2; suffix <= 20; suffix++) candidates.push(`${slug}-${suffix}`);
  }

  let last: WorktreeFailure | null = null;
  for (const name of candidates) {
    const created = await createCaseWorktree(
      repo,
      { name, branch: taskBranch(name), base },
      { git: deps.git, agentSkillDirs: registryAgentSkillDirs() }
    );
    if (created.ok) return { ok: true, worktree: created.worktree };
    last = created;
    if (requestedName || created.code !== 'ALREADY_EXISTS') break;
  }
  return {
    ok: false,
    failure: last ?? { ok: false, code: 'OPERATION_FAILED', message: 'Could not create a task worktree.' },
  };
}

/** Make sure the task has a live managed worktree, creating it on first start. */
async function ensureTaskWorktree(
  reply: FastifyReply,
  task: Task,
  deps: TaskRouteDeps,
  requestedName?: string
): Promise<{ ok: true; task: Task; name: string; path: string; branch: string } | { ok: false; fail: Fail }> {
  const resolved = await resolveRepoAt(task.repoRoot, reply, deps);
  if (!resolved.ok) return resolved;

  if (task.worktreePath) {
    const name = managedWorktreeName(resolved.repo.repoRoot, task.worktreePath);
    if (!name) {
      return {
        ok: false,
        fail: failWith(reply, ApiErrorCode.INVALID_INPUT, 'Task worktree is not a Codeman-managed worktree.'),
      };
    }
    const found = await resolveManagedWorktree(resolved.repo, name, { git: deps.git });
    if (!found.ok) return { ok: false, fail: failFrom(reply, found) };
    return { ok: true, task, name, path: found.path, branch: found.worktree.branch ?? task.branch };
  }

  const created = await createWorktreeForTask(task, resolved.repo, deps, requestedName);
  if (!created.ok) return { ok: false, fail: failFrom(reply, created.failure) };
  const updated = deps.tasks.setWorktree(task.id, {
    branch: created.worktree.branch,
    worktreePath: created.worktree.path,
  });
  if (!updated) return { ok: false, fail: failWith(reply, ApiErrorCode.NOT_FOUND, 'Task not found') };
  return {
    ok: true,
    task: updated,
    name: created.worktree.name,
    path: created.worktree.path,
    branch: created.worktree.branch,
  };
}

/**
 * Start the task's session through the existing `POST /api/sessions` create path, with the
 * worktree path as `workingDir`. The nested inject is deliberate: it reuses every gate, config
 * resolution and broadcast of the one create path instead of duplicating a second spawn path,
 * and forwards the caller's own auth so ownership is unchanged. Using `workingDir` (rather than
 * quick-start's `caseName` + `worktree`) is what lets an admin start another user's task without
 * resolving the case name inside the admin's own case space.
 */
async function createTaskSession(
  app: FastifyInstance,
  req: FastifyRequest,
  task: Task
): Promise<{ ok: true; sessionId: string } | { ok: false; status: number; message: string }> {
  const headers: Record<string, string> = {};
  for (const name of ['cookie', 'authorization', 'origin', 'referer', 'host'] as const) {
    const value = req.headers[name];
    if (typeof value === 'string' && value) headers[name] = value;
  }

  const mode = (task.cli || defaultAgentMode()) as SessionMode;
  const res = await app.inject({
    method: 'POST',
    url: '/api/sessions',
    headers,
    payload: {
      workingDir: task.worktreePath,
      mode,
      name: taskSessionName(task),
      // `model` is Claude's per-session flag; other CLIs take it in their own config object.
      ...(task.model && cliTakesSessionModel(mode) ? { model: task.model } : {}),
    },
  });

  let body: CreateSessionResponse | null = null;
  try {
    body = res.json() as CreateSessionResponse;
  } catch {
    /* a non-JSON body is handled by the status below */
  }
  if (res.statusCode >= 400 || !body || body.success === false) {
    return {
      ok: false,
      status: res.statusCode >= 400 ? res.statusCode : 502,
      message: body?.error || `The task session could not be started (HTTP ${res.statusCode}).`,
    };
  }
  const sessionId = body.data?.session?.id;
  if (!sessionId) return { ok: false, status: 502, message: 'session creation returned no session id.' };
  return { ok: true, sessionId };
}

/**
 * Send a task preamble as the session's first prompt. Waits (bounded) for the CLI's composer to
 * paint, then pastes + Enter through the mux, with a direct-PTY fallback. Never throws.
 */
export async function deliverTaskPreamble(
  target: Pick<Session, 'write' | 'writeViaMux' | 'getTerminalBuffer' | 'isIdle'>,
  preamble: string,
  options: { wait?: (ms: number) => Promise<void>; attempts?: number; settleMs?: number } = {}
): Promise<boolean> {
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const attempts = options.attempts ?? 40;
  const settleMs = options.settleMs ?? 300;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const tail = target.getTerminalBuffer().slice(-2_048);
    if (tail.includes('❯') || tail.includes('tokens')) break;
    // A CLI that paints a different composer still counts as ready once it has had a
    // couple of seconds; `isIdle()` alone is true from construction and would paste into
    // a booting pane.
    if (attempt >= 8 && target.isIdle()) break;
    await wait(250);
  }
  if (settleMs > 0) await wait(settleMs);

  const text = preamble.endsWith('\r') ? preamble : `${preamble}\r`;
  if (await target.writeViaMux(text).catch(() => false)) return true;
  if (!target.write(preamble)) return false;
  await wait(100);
  return target.write('\r');
}

async function startTask(
  app: FastifyInstance,
  ctx: SessionPort,
  req: FastifyRequest,
  reply: FastifyReply,
  task: Task,
  deps: TaskRouteDeps,
  requestedName?: string
): Promise<{ ok: true; task: Task; sessionId: string; attached: boolean } | { ok: false; fail: Fail }> {
  if (task.status === 'archived') {
    return { ok: false, fail: failWith(reply, ApiErrorCode.CONFLICT, 'An archived task cannot be started.') };
  }
  if (task.status === 'done') {
    return {
      ok: false,
      fail: failWith(reply, ApiErrorCode.CONFLICT, 'A done task cannot be started; create a new task.'),
    };
  }

  const existing = findLiveTaskSession(ctx, task);
  if (existing) {
    let updated = task;
    if (task.status === 'backlog' || task.status === 'review') {
      updated = deps.tasks.update(task.id, { status: 'working' }) ?? task;
    }
    return { ok: true, task: updated, sessionId: existing.id, attached: true };
  }

  const ensured = await ensureTaskWorktree(reply, task, deps, requestedName);
  if (!ensured.ok) return ensured;
  const foreign = liveSessionsIn(ctx, ensured.path);
  if (foreign.length > 0) {
    return {
      ok: false,
      fail: failWith(
        reply,
        ApiErrorCode.CONFLICT,
        `Worktree "${ensured.name}" already has a live session (${foreign[0].name}). One writer per worktree.`
      ),
    };
  }

  const started = await createTaskSession(app, req, ensured.task);
  if (!started.ok) {
    return { ok: false, fail: failWith(reply, apiCodeForStatus(started.status), started.message) };
  }
  const updated = deps.tasks.startSession(task.id, started.sessionId);
  if (!updated) return { ok: false, fail: failWith(reply, ApiErrorCode.NOT_FOUND, 'Task not found') };

  const session = ctx.sessions.get(started.sessionId);
  if (session) {
    void (deps.deliverPreamble ?? deliverTaskPreamble)(session, taskPreamble(updated)).catch((err: unknown) =>
      console.warn(`[Tasks] preamble delivery failed for ${task.id}:`, err)
    );
  }
  return { ok: true, task: updated, sessionId: started.sessionId, attached: false };
}

export function registerTaskRoutes(app: FastifyInstance, ctx: SessionPort, deps: TaskRouteDeps): void {
  app.get('/api/tasks', async (req): Promise<ApiResponse<{ tasks: Task[] }>> => {
    const query = parseBody(TaskListQuerySchema, req.query ?? {});
    const user = getAuthUser(req);
    const tasks = deps.tasks
      .list({ status: query.status as TaskStatus | undefined, caseName: query.caseName })
      .filter((task) => canAccessOwned(user, task.owner));
    return { success: true, data: { tasks } };
  });

  app.post('/api/tasks', async (req, reply): Promise<ApiResponse<{ task: Task; sessionId?: string }>> => {
    const body = parseBody(CreateTaskSchema, req.body);
    const titleError = taskTitleError(body.title);
    if (titleError) return failWith(reply, ApiErrorCode.INVALID_INPUT, titleError);
    const goalError = taskGoalError(body.goal);
    if (goalError) return failWith(reply, ApiErrorCode.INVALID_INPUT, goalError);
    const dodError = taskDefinitionOfDoneError(body.definitionOfDone);
    if (dodError) return failWith(reply, ApiErrorCode.INVALID_INPUT, dodError);

    const folder = await resolveLocalCaseFolder(req, body.caseName);
    if (!folder.ok) return failWith(reply, folder.code, folder.message);
    const resolved = await resolveRepoAt(folder.casePath, reply, deps);
    if (!resolved.ok) return resolved.fail;

    let task: Task;
    try {
      task = deps.tasks.create({
        title: body.title,
        goal: body.goal,
        owner: ownerFor(req),
        caseName: body.caseName,
        repoRoot: resolved.repo.repoRoot,
        baseBranch: body.baseBranch,
        cli: body.cli,
        model: body.model,
        definitionOfDone: body.definitionOfDone,
      });
    } catch (err) {
      if (err instanceof TaskValidationError) return failWith(reply, ApiErrorCode.INVALID_INPUT, err.message);
      throw err;
    }

    if (!body.start) {
      reply.code(201);
      return { success: true, data: { task } };
    }

    const started = await startTask(app, ctx, req, reply, task, deps, body.worktreeName);
    if (!started.ok) {
      // The record stays (backlog) so the worktree it may have created is not orphaned; the
      // caller can retry start or archive it.
      return failWith(
        reply,
        apiCodeOf(started.fail),
        `Task ${task.id} was created but its session did not start: ${
          started.fail.success === false ? started.fail.error : 'unknown error'
        }`
      );
    }
    reply.code(201);
    return { success: true, data: { task: started.task, sessionId: started.sessionId } };
  });

  app.get('/api/tasks/:id', async (req, reply): Promise<ApiResponse<{ task: Task; sessions: unknown[] }>> => {
    const { id } = req.params as { id: string };
    const found = lookupTask(deps, req, reply, id);
    if (!found.ok) return found.fail;
    const sessions = found.task.sessionIds
      .map((sessionId) => ctx.sessions.get(sessionId))
      .filter((session): session is Session => Boolean(session))
      .map((session) => ({
        id: session.id,
        name: session.name,
        mode: session.mode,
        status: session.status,
        workingDir: session.workingDir,
      }));
    return { success: true, data: { task: found.task, sessions } };
  });

  app.patch('/api/tasks/:id', async (req, reply): Promise<ApiResponse<{ task: Task }>> => {
    const { id } = req.params as { id: string };
    const found = lookupTask(deps, req, reply, id);
    if (!found.ok) return found.fail;
    const body = parseBody(UpdateTaskSchema, req.body);
    try {
      const task = deps.tasks.update(id, {
        title: body.title,
        goal: body.goal,
        status: body.status as TaskStatus | undefined,
        definitionOfDone: body.definitionOfDone,
      });
      if (!task) return failWith(reply, ApiErrorCode.NOT_FOUND, 'Task not found');
      return { success: true, data: { task } };
    } catch (err) {
      if (err instanceof TaskValidationError) return failWith(reply, ApiErrorCode.INVALID_INPUT, err.message);
      throw err;
    }
  });

  app.post(
    '/api/tasks/:id/start',
    async (req, reply): Promise<ApiResponse<{ task: Task; sessionId: string; attached: boolean }>> => {
      const { id } = req.params as { id: string };
      const found = lookupTask(deps, req, reply, id);
      if (!found.ok) return found.fail;
      const started = await startTask(app, ctx, req, reply, found.task, deps);
      if (!started.ok) return started.fail;
      return {
        success: true,
        data: { task: started.task, sessionId: started.sessionId, attached: started.attached },
      };
    }
  );

  app.post(
    '/api/tasks/:id/stop',
    async (req, reply): Promise<ApiResponse<{ task: Task; stoppedSessionId: string }>> => {
      const { id } = req.params as { id: string };
      const found = lookupTask(deps, req, reply, id);
      if (!found.ok) return found.fail;
      const live = findLiveTaskSession(ctx, found.task);
      if (!live) {
        return failWith(reply, ApiErrorCode.CONFLICT, 'This task has no live session to stop.');
      }
      await ctx.cleanupSession(live.id, true, 'task_stop');
      const updated =
        found.task.status === 'working' || found.task.status === 'blocked'
          ? deps.tasks.update(found.task.id, { status: 'review' })
          : found.task;
      return {
        success: true,
        data: { task: updated ?? found.task, stoppedSessionId: live.id },
      };
    }
  );

  app.post(
    '/api/tasks/:id/archive',
    async (req, reply): Promise<ApiResponse<{ task: Task; removed: RemovedWorktree | null }>> => {
      const { id } = req.params as { id: string };
      const found = lookupTask(deps, req, reply, id);
      if (!found.ok) return found.fail;
      const task = found.task;
      if (task.status === 'archived') {
        return { success: true, data: { task, removed: null } };
      }

      if (task.worktreePath) {
        const live = liveSessionsIn(ctx, task.worktreePath);
        if (live.length > 0) {
          return failWith(
            reply,
            ApiErrorCode.CONFLICT,
            `A live session is still running in this task's worktree (${live[0].name}). Stop it first, then archive.`
          );
        }
        const resolved = await resolveRepoAt(task.repoRoot, reply, deps);
        if (!resolved.ok) return resolved.fail;
        const name = managedWorktreeName(resolved.repo.repoRoot, task.worktreePath);
        if (!name) {
          return failWith(reply, ApiErrorCode.INVALID_INPUT, 'Task worktree is not a Codeman-managed worktree.');
        }
        const removed = await removeCaseWorktree(
          resolved.repo,
          {
            name,
            deleteBranch: false,
            isInUse: (path) => liveSessionsIn(ctx, path).length > 0,
          },
          { git: deps.git, dockerWorkspaces: resolved.dockerRoots }
        );
        if (!removed.ok) return failFrom(reply, removed);
        const archived = deps.tasks.archive(task.id) ?? task;
        return { success: true, data: { task: archived, removed: removed.removed } };
      }

      const archived = deps.tasks.archive(task.id) ?? task;
      return { success: true, data: { task: archived, removed: null } };
    }
  );
}
