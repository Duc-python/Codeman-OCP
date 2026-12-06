/**
 * @fileoverview Review comments on a session's diff, and the focused prompt built from them.
 *
 * A review comment is a line-anchored note on a file the agent changed. Comments are deliberately
 * separate from the task model: the task layer calls the same service later, but nothing here reads
 * task files. Storage is per session, bounded and restart-safe.
 *
 * Invariants (pinned by `test/review-comments.test.ts`):
 * - **Bounded.** At most {@link MAX_REVIEW_COMMENTS_PER_SESSION} comments per session, and each body
 *   is capped in UTF-8 bytes. A comment that would cross a bound is refused, never silently dropped.
 * - **Confined files.** `normalizeReviewFilePath` accepts only a relative path that resolves inside
 *   the session's working directory. Absolute paths and `..` escapes are refused before a comment is
 *   stored, so a UI bug cannot anchor a comment on `/etc/passwd`.
 * - **Atomic, private, best-effort persistence.** One file under the data dir, written 0600 through
 *   tmp + rename. An unreadable or malformed file is an empty store, never a failed boot. Tests use
 *   the in-memory form (`new ReviewCommentsStore(null)`).
 * - **Sent is bookkeeping, not deletion.** Sending marks `sentAt`; comments stay until resolved or
 *   deleted. Re-sending is allowed (the agent may have missed it), but the prompt never goes empty.
 *
 * @module review-comments
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';

/** Comments one session may hold. A review beyond this belongs in the task/PR description. */
export const MAX_REVIEW_COMMENTS_PER_SESSION = 500;
/** UTF-8 bytes of one comment body. */
export const MAX_REVIEW_COMMENT_BODY_BYTES = 4 * 1024;
/** Characters of a repository-relative file path. */
export const MAX_REVIEW_FILE_LENGTH = 1024;
/** Characters of an optional author label. */
export const MAX_REVIEW_AUTHOR_LENGTH = 120;
/** UTF-8 bytes of a review prompt; above this the route refuses instead of truncating silently. */
export const MAX_REVIEW_PROMPT_BYTES = 64 * 1024;

export type ReviewCommentSide = 'old' | 'new';

export interface ReviewComment {
  id: string;
  sessionId: string;
  /** Repository-relative path, normalized to `/` separators. */
  file: string;
  /** 1-based line number in the side the comment anchors to. */
  line: number;
  side: ReviewCommentSide;
  body: string;
  author?: string;
  resolved: boolean;
  createdAt: number;
  /** Epoch ms of the last time this comment went to the agent; absent until sent. */
  sentAt?: number;
}

export interface ReviewCommentInput {
  sessionId: string;
  file: string;
  line: number;
  side?: ReviewCommentSide;
  body: string;
  author?: string;
}

export type ReviewCommentErrorCode = 'limit' | 'invalid' | 'not-found';

export class ReviewCommentError extends Error {
  constructor(
    readonly code: ReviewCommentErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'ReviewCommentError';
  }
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** A body reduced to the single line the prompt uses, so a multi-line note cannot break its shape. */
export function promptSafeBody(body: string): string {
  return body.replace(/\s+/g, ' ').trim();
}

/**
 * Validate and normalize a client-supplied file path against the session's working directory.
 * Returns the repo-relative path with `/` separators, or null when it escapes the workspace.
 *
 * The check is lexical: the file may not exist (deleted files still get comments), and a symlink
 * planted inside the workspace is the session's own doing, not a client path escape.
 */
export function normalizeReviewFilePath(workingDir: string, file: unknown): string | null {
  if (typeof file !== 'string') return null;
  const raw = file.trim();
  if (!raw || raw.length > MAX_REVIEW_FILE_LENGTH || raw.includes('\0')) return null;
  if (isAbsolute(raw)) return null;
  const root = resolve(workingDir);
  const absolute = resolve(root, raw);
  const rel = relative(root, absolute);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

function validateBody(body: unknown): string {
  if (typeof body !== 'string' || !body.trim()) {
    throw new ReviewCommentError('invalid', 'Comment body must not be empty');
  }
  if (utf8Bytes(body) > MAX_REVIEW_COMMENT_BODY_BYTES) {
    throw new ReviewCommentError('invalid', `Comment body exceeds ${MAX_REVIEW_COMMENT_BODY_BYTES} bytes`);
  }
  return body;
}

function validateLine(line: unknown): number {
  if (typeof line !== 'number' || !Number.isSafeInteger(line) || line <= 0) {
    throw new ReviewCommentError('invalid', 'Comment line must be a positive integer');
  }
  return line;
}

function validateFile(file: unknown): string {
  if (typeof file !== 'string' || !file || file.length > MAX_REVIEW_FILE_LENGTH || file.includes('\0')) {
    throw new ReviewCommentError('invalid', 'Comment file must be a repository-relative path');
  }
  return file;
}

function validateAuthor(author: unknown): string | undefined {
  if (author === undefined || author === null) return undefined;
  if (typeof author !== 'string') throw new ReviewCommentError('invalid', 'Author must be a string');
  const trimmed = author.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_REVIEW_AUTHOR_LENGTH) {
    throw new ReviewCommentError('invalid', `Author exceeds ${MAX_REVIEW_AUTHOR_LENGTH} characters`);
  }
  return trimmed;
}

function validateSide(side: unknown): ReviewCommentSide {
  if (side === undefined) return 'new';
  if (side !== 'old' && side !== 'new') {
    throw new ReviewCommentError('invalid', "Comment side must be 'old' or 'new'");
  }
  return side;
}

/** One stored shape accepted from disk; anything else is dropped by the loader. */
function isStoredComment(value: unknown): value is ReviewComment {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.id === 'string' &&
    typeof c.sessionId === 'string' &&
    typeof c.file === 'string' &&
    c.file.length > 0 &&
    c.file.length <= MAX_REVIEW_FILE_LENGTH &&
    typeof c.line === 'number' &&
    Number.isSafeInteger(c.line) &&
    c.line > 0 &&
    (c.side === 'old' || c.side === 'new') &&
    typeof c.body === 'string' &&
    c.body.length > 0 &&
    utf8Bytes(c.body) <= MAX_REVIEW_COMMENT_BODY_BYTES &&
    typeof c.resolved === 'boolean' &&
    typeof c.createdAt === 'number' &&
    Number.isSafeInteger(c.createdAt) &&
    (c.author === undefined || typeof c.author === 'string') &&
    (c.sentAt === undefined || (typeof c.sentAt === 'number' && Number.isSafeInteger(c.sentAt)))
  );
}

/**
 * Per-session review comments. Construct with a file path for restart-safe storage, or with `null`
 * for an in-memory store (tests, and any caller that does not want disk IO).
 */
export class ReviewCommentsStore {
  private readonly bySession = new Map<string, ReviewComment[]>();

  constructor(private readonly filePath: string | null = null) {
    if (this.filePath) this.load();
  }

  /** Comments of one session, oldest first. */
  list(sessionId: string): ReviewComment[] {
    return (this.bySession.get(sessionId) ?? []).map((comment) => ({ ...comment }));
  }

  /** Comments not yet resolved, oldest first. These are the default send set. */
  unresolved(sessionId: string): ReviewComment[] {
    return this.list(sessionId).filter((comment) => !comment.resolved);
  }

  add(input: ReviewCommentInput): ReviewComment {
    const body = validateBody(input.body);
    const file = validateFile(input.file);
    const line = validateLine(input.line);
    const side = validateSide(input.side);
    const author = validateAuthor(input.author);
    const comments = this.bySession.get(input.sessionId) ?? [];
    if (comments.length >= MAX_REVIEW_COMMENTS_PER_SESSION) {
      throw new ReviewCommentError(
        'limit',
        `This session already has ${MAX_REVIEW_COMMENTS_PER_SESSION} review comments`
      );
    }
    const comment: ReviewComment = {
      id: `rc_${randomUUID()}`,
      sessionId: input.sessionId,
      file,
      line,
      side,
      body,
      resolved: false,
      createdAt: Date.now(),
    };
    if (author) comment.author = author;
    comments.push(comment);
    this.bySession.set(input.sessionId, comments);
    this.persist();
    return { ...comment };
  }

  /** Patch a comment's body and/or resolved flag. Returns null when the id is not in this session. */
  update(sessionId: string, commentId: string, patch: { body?: string; resolved?: boolean }): ReviewComment | null {
    const comments = this.bySession.get(sessionId);
    const comment = comments?.find((c) => c.id === commentId);
    if (!comment) return null;
    if (patch.body !== undefined) comment.body = validateBody(patch.body);
    if (patch.resolved !== undefined) {
      if (typeof patch.resolved !== 'boolean') {
        throw new ReviewCommentError('invalid', 'resolved must be a boolean');
      }
      comment.resolved = patch.resolved;
    }
    this.persist();
    return { ...comment };
  }

  /** Remove a comment. Returns false when it was not there (both id and session must match). */
  remove(sessionId: string, commentId: string): boolean {
    const comments = this.bySession.get(sessionId);
    if (!comments) return false;
    const index = comments.findIndex((c) => c.id === commentId);
    if (index === -1) return false;
    comments.splice(index, 1);
    if (!comments.length) this.bySession.delete(sessionId);
    this.persist();
    return true;
  }

  /**
   * Mark comments as sent. Unknown ids are skipped; the caller decides whether that is an error.
   * `sentAt` keeps the FIRST send time (a re-send does not rewrite it).
   */
  markSent(sessionId: string, commentIds: readonly string[]): ReviewComment[] {
    const wanted = new Set(commentIds);
    const matched: ReviewComment[] = [];
    const comments = this.bySession.get(sessionId) ?? [];
    const now = Date.now();
    for (const comment of comments) {
      if (!wanted.has(comment.id)) continue;
      if (comment.sentAt === undefined) comment.sentAt = now;
      matched.push({ ...comment });
    }
    if (matched.length) this.persist();
    return matched;
  }

  /** The persisted shape. Sessions with no comments are not written. */
  snapshot(): Record<string, ReviewComment[]> {
    const out: Record<string, ReviewComment[]> = {};
    for (const [sessionId, comments] of this.bySession) {
      if (comments.length) out[sessionId] = comments.map((comment) => ({ ...comment }));
    }
    return out;
  }

  private load(): void {
    const path = this.filePath;
    if (!path || !existsSync(path)) return;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      const source =
        parsed && typeof parsed === 'object' && 'comments' in parsed
          ? (parsed as { comments?: unknown }).comments
          : parsed;
      if (!source || typeof source !== 'object') return;
      for (const [sessionId, value] of Object.entries(source as Record<string, unknown>)) {
        if (!Array.isArray(value)) continue;
        const comments = value
          .filter(isStoredComment)
          .slice(0, MAX_REVIEW_COMMENTS_PER_SESSION)
          .map((comment) => ({ ...comment, sessionId }));
        if (comments.length) this.bySession.set(sessionId, comments);
      }
    } catch (err) {
      console.warn(`[review-comments] Failed to load ${path}, starting empty:`, err);
    }
  }

  private persist(): void {
    const path = this.filePath;
    if (!path) return;
    const tmpPath = `${path}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      // 0600: comments can quote code and customer data, like a prompt can.
      rmSync(tmpPath, { force: true });
      writeFileSync(tmpPath, JSON.stringify({ version: 1, comments: this.snapshot() }), { mode: 0o600 });
      renameSync(tmpPath, path);
    } catch (err) {
      console.warn(`[review-comments] Failed to persist ${path}:`, err);
    }
  }
}

export interface ReviewPromptInput {
  sessionId: string;
  comments: readonly ReviewComment[];
  /** The task's goal/acceptance criteria, when the task layer supplies one. */
  goal?: string;
}

/**
 * Build the focused prompt the agent receives. One comment per line, file:line first, the side in
 * parentheses, the body collapsed to a single line. The footer asks for checks and a report, not a
 * generic "look at the diff".
 */
export function buildReviewPrompt({ sessionId, comments, goal }: ReviewPromptInput): string {
  if (!comments.length) throw new ReviewCommentError('invalid', 'No review comments to send');
  const lines = [`Review comments on session ${sessionId.slice(0, 8)}:`];
  const trimmedGoal = goal?.trim();
  if (trimmedGoal) lines.push('', `Task goal: ${trimmedGoal}`);
  for (const comment of comments) {
    lines.push(`- ${comment.file}:${comment.line} (${comment.side}): ${promptSafeBody(comment.body)}`);
  }
  lines.push('', 'Fix these, run the relevant checks, then report back.');
  return lines.join('\n');
}
