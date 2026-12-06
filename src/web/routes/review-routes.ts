/**
 * @fileoverview Review → PR routes, session-scoped: diff comments, "send review to agent", draft PRs
 * and (opt-in) project checks.
 *
 * The task layer will call the same services later; nothing here reads task files. The routes are
 * deliberately thin: validation and confinement live in `src/review-comments.ts`, gh execution in
 * `src/review-pr.ts`, check execution in `src/review-checks.ts`.
 *
 * Contract notes:
 * - Every route is session-scoped and goes through `findSessionOrFail`, so multi-user ownership is
 *   the same check as every other session route.
 * - Sending is explicit and batched. Nothing is sent when a comment is created; an empty send is a
 *   400, never an empty prompt typed into the pane.
 * - `gh` is optional. A missing/unauth CLI answers 200 with `ok:false` and the exact command to copy.
 * - Checks require `confirm: true`; without it nothing is executed, including auto-detected scripts.
 * - Live check progress is an optional callback (`onCheckProgress`), not a WebServer import: the
 *   server wires it to SSE, and the POST response remains the final run for callers that wait.
 * - PR and checks are refused for remote, Docker and adopted sessions: gh/commands here would run on
 *   the host against a workspace those sessions do not own.
 *
 * @consumedby web/server
 * @module web/routes/review-routes
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { dataPath } from '../../config/instance.js';
import {
  MAX_REVIEW_AUTHOR_LENGTH,
  MAX_REVIEW_COMMENT_BODY_BYTES,
  MAX_REVIEW_FILE_LENGTH,
  MAX_REVIEW_PROMPT_BYTES,
  ReviewCommentError,
  ReviewCommentsStore,
  buildReviewPrompt,
  normalizeReviewFilePath,
} from '../../review-comments.js';
import {
  PrStateStore,
  createPullRequest,
  normalizePrRequest,
  viewPullRequest,
  type CommandRunner,
} from '../../review-pr.js';
import {
  MAX_CHECK_OUTPUT_CHARS,
  MAX_CHECKS_PER_BATCH,
  CheckRunner,
  detectChecks,
  type CheckRun,
  type CheckSpec,
} from '../../review-checks.js';
import { ApiErrorCode, createErrorResponse, getErrorMessage, type ApiResponse } from '../../types.js';
import { findSessionOrFail, ownerFor, parseBody } from '../route-helpers.js';
import type { SessionPort } from '../ports/index.js';
import type { Session } from '../../session.js';

export interface ReviewRouteDeps {
  /** Defaults to the persistent store under the data dir; tests inject an in-memory one. */
  comments?: ReviewCommentsStore;
  prState?: PrStateStore;
  checks?: CheckRunner;
  /** The one delivery path; defaults to the same mux-then-PTY rules as `POST …/input`. */
  sendInput?: (session: Session, text: string) => Promise<boolean>;
  /** Injected in unit tests; the production default spawns `gh` with an argv array. */
  runner?: CommandRunner;
  /**
   * Live check progress. The server wires this to the SSE bus; the route module stays unaware of
   * WebServer. Called with cloned snapshots only, and never for a batch the caller did not start.
   */
  onCheckProgress?: (sessionId: string, run: CheckRun) => void;
}

const CreateReviewCommentSchema = z.object({
  file: z.string().min(1).max(MAX_REVIEW_FILE_LENGTH),
  line: z.number().int().positive(),
  side: z.enum(['old', 'new']).optional(),
  body: z.string().min(1).max(MAX_REVIEW_COMMENT_BODY_BYTES),
  author: z.string().max(MAX_REVIEW_AUTHOR_LENGTH).optional(),
});

const PatchReviewCommentSchema = z
  .object({
    body: z.string().min(1).max(MAX_REVIEW_COMMENT_BODY_BYTES).optional(),
    resolved: z.boolean().optional(),
  })
  .refine((value) => value.body !== undefined || value.resolved !== undefined, {
    message: 'Provide body and/or resolved',
  });

const SendReviewSchema = z.object({
  commentIds: z.array(z.string().max(80)).max(500).optional(),
  goal: z.string().max(4000).optional(),
});

const CreatePrSchema = z.object({
  title: z.string().max(200).optional(),
  body: z.string().max(20_000).optional(),
  draft: z.boolean().optional(),
  base: z.string().max(200).optional(),
  head: z.string().max(200).optional(),
});

const CheckCommandSchema = z.object({
  name: z.string().min(1).max(80),
  command: z
    .string()
    .min(1)
    .max(1000)
    .refine((value) => !/[\0\r\n]/.test(value), 'command must be one line'),
});

const ChecksSchema = z.object({
  commands: z.array(CheckCommandSchema).min(1).max(MAX_CHECKS_PER_BATCH).optional(),
  /** Explicit consent: without this nothing runs, including auto-detected scripts. */
  confirm: z.boolean().optional(),
  timeoutMs: z
    .number()
    .int()
    .positive()
    .max(10 * 60 * 1000)
    .optional(),
});

function commentErrorResponse(reply: { code: (status: number) => unknown }, err: ReviewCommentError) {
  reply.code(err.code === 'not-found' ? 404 : err.code === 'limit' ? 409 : 400);
  return createErrorResponse(
    err.code === 'not-found'
      ? ApiErrorCode.NOT_FOUND
      : err.code === 'limit'
        ? ApiErrorCode.CONFLICT
        : ApiErrorCode.INVALID_INPUT,
    err.message
  );
}

/** Remote, Docker and adopted sessions must not run host-side git/gh/commands. */
function unsupported(reply: { code: (status: number) => unknown }, what: string) {
  reply.code(400);
  return createErrorResponse(
    ApiErrorCode.INVALID_INPUT,
    `${what} is not available for remote, Docker or adopted sessions`
  );
}

/**
 * Deliver a review prompt through the same write paths a person's prompt takes: paste
 * through the mux (which presses Enter separately) with a PTY fallback. The caller passes
 * the body only; the trailing `\r` is what submits it — `writeViaMux` sends exactly the
 * bytes it is given, so omitting it would leave the review sitting in the composer.
 */
export async function deliverReviewInput(session: Session, text: string): Promise<boolean> {
  const submitted = text.endsWith('\r') ? text : `${text}\r`;
  if (await session.writeViaMux(submitted, { fromUser: true }).catch(() => false)) return true;
  return session.write(submitted, { fromUser: true });
}

export function registerReviewRoutes(app: FastifyInstance, ctx: SessionPort, deps: ReviewRouteDeps = {}): void {
  const comments = deps.comments ?? new ReviewCommentsStore(dataPath('review-comments.json'));
  const prState = deps.prState ?? new PrStateStore(dataPath('review-pr-state.json'));
  const checks = deps.checks ?? new CheckRunner();
  const sendInput = deps.sendInput ?? deliverReviewInput;

  app.get('/api/sessions/:id/review-comments', async (req): Promise<ApiResponse<unknown>> => {
    const { id } = req.params as { id: string };
    findSessionOrFail(ctx, id, req);
    const all = comments.list(id);
    return {
      success: true,
      data: { comments: all, count: all.length, unresolved: all.filter((c) => !c.resolved).length },
    };
  });

  app.post('/api/sessions/:id/review-comments', async (req, reply): Promise<ApiResponse<unknown>> => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const body = parseBody(CreateReviewCommentSchema, req.body);
    const file = normalizeReviewFilePath(session.workingDir, body.file);
    if (!file) {
      reply.code(400);
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'file must be a relative path inside the session workspace'
      );
    }
    try {
      const comment = comments.add({
        sessionId: id,
        file,
        line: body.line,
        side: body.side,
        body: body.body,
        author: body.author ?? ownerFor(req),
      });
      return { success: true, data: comment };
    } catch (err) {
      if (err instanceof ReviewCommentError) return commentErrorResponse(reply, err);
      throw err;
    }
  });

  app.patch('/api/sessions/:id/review-comments/:commentId', async (req, reply): Promise<ApiResponse<unknown>> => {
    const { id, commentId } = req.params as { id: string; commentId: string };
    findSessionOrFail(ctx, id, req);
    const body = parseBody(PatchReviewCommentSchema, req.body);
    try {
      const updated = comments.update(id, commentId, body);
      if (!updated) {
        reply.code(404);
        return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Review comment not found');
      }
      return { success: true, data: updated };
    } catch (err) {
      if (err instanceof ReviewCommentError) return commentErrorResponse(reply, err);
      throw err;
    }
  });

  app.delete('/api/sessions/:id/review-comments/:commentId', async (req, reply): Promise<ApiResponse<unknown>> => {
    const { id, commentId } = req.params as { id: string; commentId: string };
    findSessionOrFail(ctx, id, req);
    if (!comments.remove(id, commentId)) {
      reply.code(404);
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Review comment not found');
    }
    return { success: true, data: { deleted: true, id: commentId } };
  });

  app.post('/api/sessions/:id/review/send', async (req, reply): Promise<ApiResponse<unknown>> => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    const body = parseBody(SendReviewSchema, req.body);
    const all = comments.list(id);
    let selected = all.filter((comment) => !comment.resolved);
    if (body.commentIds) {
      const wanted = new Set(body.commentIds);
      const found = all.filter((comment) => wanted.has(comment.id));
      if (found.length !== wanted.size) {
        reply.code(404);
        return createErrorResponse(ApiErrorCode.NOT_FOUND, 'One or more review comments were not found');
      }
      selected = found;
    }
    if (!selected.length) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'There are no review comments to send');
    }
    let prompt: string;
    try {
      prompt = buildReviewPrompt({ sessionId: id, comments: selected, goal: body.goal });
    } catch (err) {
      if (err instanceof ReviewCommentError) return commentErrorResponse(reply, err);
      throw err;
    }
    if (Buffer.byteLength(prompt, 'utf8') > MAX_REVIEW_PROMPT_BYTES) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'The review prompt is too large to send');
    }
    let delivered = false;
    try {
      delivered = await sendInput(session, prompt);
    } catch (err) {
      console.warn(`[review] Failed to deliver review for ${id}: ${getErrorMessage(err)}`);
    }
    if (!delivered) {
      reply.code(500);
      return createErrorResponse(
        ApiErrorCode.OPERATION_FAILED,
        'The session did not accept the review prompt; no comments were marked as sent'
      );
    }
    const sent = comments.markSent(
      id,
      selected.map((comment) => comment.id)
    );
    return {
      success: true,
      data: {
        prompt,
        commentIds: sent.map((comment) => comment.id),
        sentAt: sent[0]?.sentAt ?? Date.now(),
      },
    };
  });

  app.post('/api/sessions/:id/pr', async (req, reply): Promise<ApiResponse<unknown>> => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    if (session.remote || session.docker || session.isAdopted) return unsupported(reply, 'Pull requests');
    const body = parseBody(CreatePrSchema, req.body);
    const spec = normalizePrRequest(body, id);
    if (!spec) {
      reply.code(400);
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Invalid PR title, body or branch name');
    }
    const result = await createPullRequest({ cwd: session.workingDir, spec, runner: deps.runner });
    if (result.ok) {
      prState.set(id, {
        title: spec.title,
        draft: spec.draft,
        ...(result.url !== undefined ? { url: result.url } : {}),
        ...(result.number !== undefined ? { number: result.number } : {}),
        ...(spec.base !== undefined ? { base: spec.base } : {}),
        ...(spec.head !== undefined ? { head: spec.head } : {}),
      });
    }
    return { success: true, data: result };
  });

  app.get('/api/sessions/:id/pr', async (req, reply): Promise<ApiResponse<unknown>> => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    if (session.remote || session.docker || session.isAdopted) return unsupported(reply, 'Pull requests');
    const view = await viewPullRequest({ cwd: session.workingDir, runner: deps.runner });
    return { success: true, data: { ...view, stored: prState.get(id) } };
  });

  app.get('/api/sessions/:id/checks', async (req): Promise<ApiResponse<unknown>> => {
    const { id } = req.params as { id: string };
    findSessionOrFail(ctx, id, req);
    return { success: true, data: { runs: checks.list(id), outputTailMax: MAX_CHECK_OUTPUT_CHARS } };
  });

  app.post('/api/sessions/:id/checks', async (req, reply): Promise<ApiResponse<unknown>> => {
    const { id } = req.params as { id: string };
    const session = findSessionOrFail(ctx, id, req);
    if (session.remote || session.docker || session.isAdopted) return unsupported(reply, 'Checks');
    const body = parseBody(ChecksSchema, req.body);
    if (body.confirm !== true) {
      reply.code(400);
      return createErrorResponse(
        ApiErrorCode.INVALID_INPUT,
        'Running checks requires confirm: true; nothing was executed'
      );
    }
    if (checks.hasActive(id)) {
      reply.code(409);
      return createErrorResponse(ApiErrorCode.CONFLICT, 'A check run is already active for this session');
    }
    let specs: CheckSpec[];
    if (body.commands) {
      specs = body.commands;
    } else {
      specs = detectChecks(session.workingDir);
      if (!specs.length) {
        reply.code(400);
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          'No commands were supplied and package.json has no test/lint/build/typecheck script'
        );
      }
    }
    const onProgress = deps.onCheckProgress;
    const run = await checks.run(id, session.workingDir, specs, {
      timeoutMs: body.timeoutMs,
      ...(onProgress ? { onProgress: (snapshot: CheckRun) => onProgress(id, snapshot) } : {}),
    });
    return { success: true, data: run };
  });

  app.delete('/api/sessions/:id/checks/:runId', async (req, reply): Promise<ApiResponse<unknown>> => {
    const { id, runId } = req.params as { id: string; runId: string };
    findSessionOrFail(ctx, id, req);
    if (!checks.cancel(id, runId)) {
      reply.code(404);
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'No running check batch with that id');
    }
    return { success: true, data: { cancelled: true, runId } };
  });
}
