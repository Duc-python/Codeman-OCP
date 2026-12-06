/**
 * @fileoverview Draft-PR creation for a session, through the user's own `gh` CLI.
 *
 * The product rule is "`gh` is optional and degrades to a copyable command" (agent-workspace plan).
 * So every failure that is the ENVIRONMENT's (no gh, not logged in) still returns a ready-to-paste
 * command; the user is never stuck. A failure that is the COMMAND's returns the same command plus
 * gh's stderr tail.
 *
 * Safety:
 * - The command is always `spawn('gh', argsArray)`: no shell, so a title/body containing `$(…)`,
 *   quotes or backticks is data, never code. The copyable text is quoted for a shell separately.
 * - `base`/`head` are validated as plain git ref names before they become arguments, so a value
 *   beginning with `-` cannot become an option.
 * - Output is bounded; only the URL and a stderr tail leave this module.
 * - PR state is a small 0600 file under the data dir, written atomically and loaded best-effort.
 *
 * @module review-pr
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** One command's bounded result. `error` is the spawn error code/message (e.g. ENOENT). */
export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
  timedOut?: boolean;
}

export interface CommandOptions {
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type CommandRunner = (file: string, args: readonly string[], options: CommandOptions) => Promise<CommandResult>;

/** How much stdout/stderr one gh call may leave behind. */
const MAX_COMMAND_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
/** `gh auth status` is local; a hung credential helper is the only reason it needs a timeout. */
const AUTH_TIMEOUT_MS = 15_000;

/** Default runner: spawn with an argv array, no shell, bounded output and a hard timeout. */
export const runCommand: CommandRunner = (file, args, options) =>
  new Promise((resolveResult) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const timerRef: { current?: NodeJS.Timeout } = {};
    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const append = (current: string, chunk: Buffer | string): string => {
      const next = current + chunk.toString();
      return next.length > MAX_COMMAND_OUTPUT_CHARS ? next.slice(-MAX_COMMAND_OUTPUT_CHARS) : next;
    };
    const finish = (code: number | null, error?: string): void => {
      if (settled) return;
      settled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      const result: CommandResult = { code, stdout, stderr };
      if (error) result.error = error;
      if (timedOut) result.timedOut = true;
      resolveResult(result);
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    child.on('error', (err: NodeJS.ErrnoException) => finish(null, err.code ?? err.message));
    child.on('close', (code) => finish(code));
    timerRef.current = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);
    timerRef.current.unref();
  });

export interface PrRequest {
  title?: string;
  body?: string;
  draft?: boolean;
  base?: string;
  head?: string;
}

export interface PrSpec {
  title: string;
  body: string;
  draft: boolean;
  base?: string;
  head?: string;
}

export interface PrCreateOk {
  ok: true;
  command: string;
  url?: string;
  number?: number;
}
export interface PrCreateFailed {
  ok: false;
  reason: 'gh-missing' | 'gh-not-authenticated' | 'gh-failed';
  command: string;
  error?: string;
}
export type PrCreateResult = PrCreateOk | PrCreateFailed;

export interface PrViewOk {
  ok: true;
  pr: {
    state?: string;
    mergeable?: string;
    statusCheckRollup?: unknown;
    url?: string;
    number?: number;
    title?: string;
  };
}
export interface PrViewFailed {
  ok: false;
  reason: 'gh-missing' | 'no-pr' | 'gh-failed';
  error?: string;
}
export type PrViewResult = PrViewOk | PrViewFailed;

const MAX_TITLE = 200;
const MAX_BODY = 20_000;

/**
 * Git ref names we will pass to gh. Deliberately strict: alphanumeric first character (so never an
 * option), no whitespace, no `..`, no `@{`, no backslash, no trailing slash or `.lock`.
 */
const REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export function isValidRefName(value: string): boolean {
  return (
    REF_NAME.test(value) &&
    !value.includes('..') &&
    !value.includes('@{') &&
    !value.includes('\\') &&
    !value.endsWith('/') &&
    !value.endsWith('.lock')
  );
}

/**
 * Fill in the defaults a session-scoped PR needs. Returns null when a title/body/ref is over a
 * bound or malformed; the route turns that into a 400.
 */
export function normalizePrRequest(request: PrRequest, sessionId: string): PrSpec | null {
  const title = (request.title ?? `Codeman review: ${sessionId.slice(0, 8)}`).trim();
  const body = request.body ?? 'Draft pull request created from Codeman.';
  if (!title || title.length > MAX_TITLE) return null;
  if (body.length > MAX_BODY) return null;
  for (const ref of [request.base, request.head]) {
    if (ref !== undefined && !isValidRefName(ref)) return null;
  }
  const spec: PrSpec = { title, body, draft: request.draft !== false };
  if (request.base !== undefined) spec.base = request.base;
  if (request.head !== undefined) spec.head = request.head;
  return spec;
}

/** The argv for `gh pr create`, in the order gh documents. Exported so tests pin the array. */
export function prCommandArgs(spec: PrSpec): string[] {
  const args = ['pr', 'create'];
  if (spec.draft) args.push('--draft');
  if (spec.base) args.push('--base', spec.base);
  if (spec.head) args.push('--head', spec.head);
  args.push('--title', spec.title, '--body', spec.body);
  return args;
}

/** POSIX quoting for the copyable command only; execution always uses the argv array. */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function prCommandText(spec: PrSpec): string {
  return ['gh', ...prCommandArgs(spec)].map(shellQuote).join(' ');
}

const isMissing = (result: CommandResult): boolean => result.error === 'ENOENT' || /ENOENT/.test(result.error ?? '');

const tail = (text: string, max = 2000): string => (text.length > max ? text.slice(-max) : text);

/**
 * Detect gh + auth, then create the PR in `cwd`. Missing gh/auth answers `ok:false` with the exact
 * command to copy; it never throws for those.
 */
export async function createPullRequest(options: {
  cwd: string;
  spec: PrSpec;
  runner?: CommandRunner;
  timeoutMs?: number;
}): Promise<PrCreateResult> {
  const runner = options.runner ?? runCommand;
  const command = prCommandText(options.spec);
  const auth = await runner('gh', ['auth', 'status'], {
    cwd: options.cwd,
    timeoutMs: AUTH_TIMEOUT_MS,
  });
  if (isMissing(auth)) {
    return { ok: false, reason: 'gh-missing', command, error: 'The GitHub CLI (gh) is not installed' };
  }
  if (auth.code !== 0) {
    return {
      ok: false,
      reason: 'gh-not-authenticated',
      command,
      error: tail(auth.stderr || auth.stdout) || 'gh is not logged in',
    };
  }
  const created = await runner('gh', prCommandArgs(options.spec), {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
  });
  if (isMissing(created)) {
    return { ok: false, reason: 'gh-missing', command, error: 'The GitHub CLI (gh) is not installed' };
  }
  if (created.code !== 0) {
    return {
      ok: false,
      reason: 'gh-failed',
      command,
      error: tail(created.stderr || created.stdout) || `gh pr create exited ${created.code}`,
    };
  }
  const url = created.stdout.match(/https:\/\/[^\s]*\/pull\/\d+/)?.[0];
  const number = url ? Number(url.match(/\/pull\/(\d+)/)?.[1]) : undefined;
  const ok: PrCreateOk = { ok: true, command };
  if (url) ok.url = url;
  if (number && Number.isSafeInteger(number)) ok.number = number;
  return ok;
}

/** `gh pr view` for the current branch. No network in tests: a fake gh answers the JSON. */
export async function viewPullRequest(options: {
  cwd: string;
  runner?: CommandRunner;
  timeoutMs?: number;
}): Promise<PrViewResult> {
  const runner = options.runner ?? runCommand;
  const result = await runner('gh', ['pr', 'view', '--json', 'state,mergeable,statusCheckRollup,url,number,title'], {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? AUTH_TIMEOUT_MS,
  });
  if (isMissing(result)) return { ok: false, reason: 'gh-missing', error: 'The GitHub CLI (gh) is not installed' };
  if (result.code !== 0) {
    const error = tail(result.stderr || result.stdout);
    const noPr = /no (open )?pull requests? found|no pull requests? match/i.test(error);
    return { ok: false, reason: noPr ? 'no-pr' : 'gh-failed', error: error || `gh pr view exited ${result.code}` };
  }
  try {
    const parsed = JSON.parse(result.stdout) as PrViewOk['pr'];
    if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
    return { ok: true, pr: parsed };
  } catch {
    return { ok: false, reason: 'gh-failed', error: 'gh pr view did not return JSON' };
  }
}

export interface StoredPrState {
  sessionId: string;
  url?: string;
  number?: number;
  title: string;
  base?: string;
  head?: string;
  draft: boolean;
  createdAt: number;
  updatedAt: number;
}

const MAX_STORED_PRS = 200;

function isStoredPr(value: unknown): value is StoredPrState {
  if (!value || typeof value !== 'object') return false;
  const p = value as Record<string, unknown>;
  return (
    typeof p.sessionId === 'string' &&
    typeof p.title === 'string' &&
    typeof p.draft === 'boolean' &&
    typeof p.createdAt === 'number' &&
    typeof p.updatedAt === 'number' &&
    (p.url === undefined || typeof p.url === 'string') &&
    (p.number === undefined || typeof p.number === 'number') &&
    (p.base === undefined || typeof p.base === 'string') &&
    (p.head === undefined || typeof p.head === 'string')
  );
}

/**
 * Last PR per session, so `GET /pr` can still say what was created when gh is gone. One 0600 file,
 * atomic writes, best-effort load, bounded to the most recent sessions.
 */
export class PrStateStore {
  private readonly bySession = new Map<string, StoredPrState>();

  constructor(private readonly filePath: string | null = null) {
    if (this.filePath) this.load();
  }

  get(sessionId: string): StoredPrState | null {
    const entry = this.bySession.get(sessionId);
    return entry ? { ...entry } : null;
  }

  set(
    sessionId: string,
    value: Pick<StoredPrState, 'title' | 'draft'> & Partial<Pick<StoredPrState, 'url' | 'number' | 'base' | 'head'>>
  ): StoredPrState {
    const now = Date.now();
    const previous = this.bySession.get(sessionId);
    const entry: StoredPrState = {
      sessionId,
      title: value.title,
      draft: value.draft,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    if (value.url !== undefined) entry.url = value.url;
    if (value.number !== undefined) entry.number = value.number;
    if (value.base !== undefined) entry.base = value.base;
    if (value.head !== undefined) entry.head = value.head;
    this.bySession.set(sessionId, entry);
    if (this.bySession.size > MAX_STORED_PRS) {
      const oldest = [...this.bySession.values()].sort((a, b) => a.updatedAt - b.updatedAt)[0];
      this.bySession.delete(oldest.sessionId);
    }
    this.persist();
    return { ...entry };
  }

  snapshot(): Record<string, StoredPrState> {
    return Object.fromEntries([...this.bySession].map(([id, entry]) => [id, { ...entry }]));
  }

  private load(): void {
    const path = this.filePath;
    if (!path || !existsSync(path)) return;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      const source =
        parsed && typeof parsed === 'object' && 'prs' in parsed ? (parsed as { prs?: unknown }).prs : parsed;
      if (!source || typeof source !== 'object') return;
      for (const [sessionId, value] of Object.entries(source as Record<string, unknown>)) {
        if (isStoredPr(value)) this.bySession.set(sessionId, { ...value, sessionId });
      }
    } catch (err) {
      console.warn(`[review-pr] Failed to load ${path}, starting empty:`, err);
    }
  }

  private persist(): void {
    const path = this.filePath;
    if (!path) return;
    const tmpPath = `${path}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      rmSync(tmpPath, { force: true });
      writeFileSync(tmpPath, JSON.stringify({ version: 1, prs: this.snapshot() }), { mode: 0o600 });
      renameSync(tmpPath, path);
    } catch (err) {
      console.warn(`[review-pr] Failed to persist ${path}:`, err);
    }
  }
}
