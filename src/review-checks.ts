/**
 * @fileoverview Sequential project checks for the review → PR flow.
 *
 * A check is a named, exact command run in the session's working directory. The task layer will
 * store these later; this module only runs one batch and remembers the recent batches.
 *
 * Safety and lifecycle rules (pinned by `test/review-checks.test.ts`):
 * - **Explicit opt-in.** The route refuses a batch without `confirm: true`; auto-detection is only a
 *   convenience for the commands, never the consent.
 * - **Exact command, no interpolation.** The stored command string is the shell input, byte for
 *   byte. Nothing is built by concatenating a name or path into it.
 * - **Bounded.** Output keeps only the last {@link MAX_CHECK_OUTPUT_CHARS}; one check has a hard
 *   timeout; a batch is sequential, so a check cannot race another in the same workspace.
 * - **Kill the group.** POSIX runs each check detached and a timeout/cancel kills the process group,
 *   not just the shell, so a test runner's children cannot outlive the check.
 * - **Cancel is a state, not an exception.** The POST resolves with the batch, marking the running
 *   and remaining checks `cancelled`.
 * - **Progress is a clone.** `RunChecksOptions.onProgress` receives cloned snapshots, never the
 *   mutable internal batch, and a throwing listener cannot fail the run.
 *
 * @module review-checks
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Per-check hard timeout used when the request does not name one. */
export const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60 * 1000;
/** The route clamps a caller's timeout to this range (tests use the low end). */
export const MIN_CHECK_TIMEOUT_MS = 100;
export const MAX_CHECK_TIMEOUT_MS = 10 * 60 * 1000;
/** Output tail kept per check. Enough to see the failing assertion, not the whole build log. */
export const MAX_CHECK_OUTPUT_CHARS = 8 * 1024;
/** Batches remembered per session. */
const MAX_HISTORY_PER_SESSION = 10;
/** Commands one batch may hold. */
export const MAX_CHECKS_PER_BATCH = 20;

export interface CheckSpec {
  name: string;
  command: string;
}

export type CheckStatus = 'running' | 'passed' | 'failed' | 'timeout' | 'cancelled' | 'error';

export interface CheckResult {
  /** Stable per check within a batch, e.g. `chk_<uuid>`. */
  id: string;
  name: string;
  command: string;
  status: CheckStatus;
  exitCode: number | null;
  startedAt: number;
  finishedAt?: number;
  outputTail: string;
}

export type BatchStatus = 'running' | 'passed' | 'failed' | 'cancelled';

export interface CheckRun {
  /** Batch id; this is the `runId` the cancel route takes. */
  runId: string;
  sessionId: string;
  status: BatchStatus;
  startedAt: number;
  finishedAt?: number;
  checks: CheckResult[];
}

interface ActiveRun {
  run: CheckRun;
  cancelled: boolean;
  child: ChildProcess | null;
}

export interface RunChecksOptions {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /**
   * Called with a CLONE of the batch at the start, when each check starts and finishes, and once
   * with the final status. Best-effort: a throwing listener never fails the checks. Absent means
   * exactly the old behavior.
   */
  onProgress?: (snapshot: CheckRun) => void;
}

/** Kill a detached shell's whole process group; fall back to the child on Windows or ESRCH. */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      /* already gone, or not a group leader */
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

function clampTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CHECK_TIMEOUT_MS;
  if (!Number.isFinite(value)) return DEFAULT_CHECK_TIMEOUT_MS;
  return Math.min(MAX_CHECK_TIMEOUT_MS, Math.max(MIN_CHECK_TIMEOUT_MS, Math.trunc(value)));
}

/**
 * Run one exact command through a shell, detached on POSIX so the process group can be killed.
 * Resolves only once the child has closed (or failed to spawn).
 */
function runOne(
  spec: CheckSpec,
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  isCancelled: () => boolean,
  setChild: (child: ChildProcess | null) => void
): Promise<Pick<CheckResult, 'status' | 'exitCode' | 'startedAt' | 'finishedAt' | 'outputTail'>> {
  return new Promise((resolveResult) => {
    const startedAt = Date.now();
    let output = '';
    let settled = false;
    let timedOut = false;
    const timerRef: { current?: NodeJS.Timeout } = {};
    const append = (chunk: Buffer | string): void => {
      output += chunk.toString();
      if (output.length > MAX_CHECK_OUTPUT_CHARS) output = output.slice(-MAX_CHECK_OUTPUT_CHARS);
    };
    const finish = (status: CheckStatus, exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
      resolveResult({ status, exitCode, startedAt, finishedAt: Date.now(), outputTail: output });
    };
    let child: ChildProcess;
    try {
      child = spawn(spec.command, {
        cwd,
        env,
        shell: true,
        // A new process group is what makes a test runner's grandchildren killable. Windows does
        // not have process groups in the POSIX sense, so there the child.kill fallback is used.
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      append(`${err instanceof Error ? err.message : String(err)}\n`);
      finish('error', null);
      return;
    }
    setChild(child);
    child.stdout?.on('data', (chunk: Buffer) => append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => append(chunk));
    child.on('error', (err) => {
      append(`${err.message}\n`);
      finish('error', null);
    });
    child.on('close', (code) => {
      setChild(null);
      if (isCancelled()) finish('cancelled', code);
      else if (timedOut) finish('timeout', code);
      else finish(code === 0 ? 'passed' : 'failed', code);
    });
    timerRef.current = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    timerRef.current.unref();
  });
}

export class CheckRunner {
  private readonly active = new Map<string, ActiveRun>();
  private readonly history = new Map<string, CheckRun[]>();

  hasActive(sessionId: string): boolean {
    for (const entry of this.active.values()) if (entry.run.sessionId === sessionId) return true;
    return false;
  }

  /**
   * Run the batch sequentially. Resolves after every check has a terminal status — including when
   * `cancel()` interrupts it. A second concurrent batch for the same session is the caller's error;
   * the route checks {@link hasActive} first.
   */
  async run(
    sessionId: string,
    cwd: string,
    specs: readonly CheckSpec[],
    options: RunChecksOptions = {}
  ): Promise<CheckRun> {
    const timeoutMs = clampTimeout(options.timeoutMs);
    const env = { ...process.env, NO_COLOR: '1', ...options.env };
    const run: CheckRun = {
      runId: `chk_${randomUUID()}`,
      sessionId,
      status: 'running',
      startedAt: Date.now(),
      checks: [],
    };
    const entry: ActiveRun = { run, cancelled: false, child: null };
    this.active.set(run.runId, entry);
    // Every listener sees a clone: the internal batch keeps mutating while the run is live.
    const emit = (): void => {
      if (!options.onProgress) return;
      try {
        options.onProgress(cloneRun(run));
      } catch {
        /* progress is best-effort; a bad listener must not fail the checks */
      }
    };
    try {
      emit();
      for (const spec of specs) {
        const startedAt = Date.now();
        const result: CheckResult = {
          id: `chk_${randomUUID()}`,
          name: spec.name,
          command: spec.command,
          status: 'running',
          exitCode: null,
          startedAt,
          outputTail: '',
        };
        run.checks.push(result);
        emit();
        if (entry.cancelled) {
          result.status = 'cancelled';
          result.finishedAt = Date.now();
          emit();
          continue;
        }
        const outcome = await runOne(
          spec,
          cwd,
          timeoutMs,
          env,
          () => entry.cancelled,
          (child) => {
            entry.child = child;
          }
        );
        Object.assign(result, outcome);
        // A cancel that arrived in the same tick as the close still wins for the batch status.
        if (entry.cancelled && result.status === 'passed') result.status = 'cancelled';
        emit();
      }
      run.status = entry.cancelled
        ? 'cancelled'
        : run.checks.every((check) => check.status === 'passed')
          ? 'passed'
          : 'failed';
      run.finishedAt = Date.now();
      emit();
      return this.finish(entry);
    } finally {
      entry.child = null;
      this.active.delete(run.runId);
    }
  }

  /** Cancel a running batch. Returns false when the id is unknown or already finished. */
  cancel(sessionId: string, runId: string): boolean {
    const entry = this.active.get(runId);
    if (!entry || entry.run.sessionId !== sessionId) return false;
    entry.cancelled = true;
    if (entry.child) killTree(entry.child);
    return true;
  }

  /** Active batches first (newest first), then finished history. Clones, so callers cannot mutate. */
  list(sessionId: string): CheckRun[] {
    const active = [...this.active.values()]
      .filter((entry) => entry.run.sessionId === sessionId)
      .sort((a, b) => b.run.startedAt - a.run.startedAt)
      .map((entry) => cloneRun(entry.run));
    return [...active, ...(this.history.get(sessionId) ?? []).map(cloneRun)];
  }

  private finish(entry: ActiveRun): CheckRun {
    const run = cloneRun(entry.run);
    const history = this.history.get(run.sessionId) ?? [];
    history.unshift(run);
    if (history.length > MAX_HISTORY_PER_SESSION) history.length = MAX_HISTORY_PER_SESSION;
    this.history.set(run.sessionId, history);
    return run;
  }
}

function cloneRun(run: CheckRun): CheckRun {
  return { ...run, checks: run.checks.map((check) => ({ ...check })) };
}

/** Commands a package.json declares that are worth running before a PR. */
const KNOWN_SCRIPTS = ['test', 'lint', 'build', 'typecheck'] as const;

function detectPackageManager(cwd: string): string {
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(cwd, 'bun.lockb')) || existsSync(join(cwd, 'bun.lock'))) return 'bun';
  return 'npm';
}

/**
 * Read `package.json` and map its known scripts to commands. Only the standard names are used, and
 * the script name comes from the parsed object, never from the request, so a script cannot smuggle a
 * different command through the name.
 */
export function detectChecks(cwd: string): CheckSpec[] {
  const path = join(cwd, 'package.json');
  if (!existsSync(path)) return [];
  let scripts: unknown;
  try {
    const pkg = JSON.parse(readFileSync(path, 'utf8')) as { scripts?: unknown };
    scripts = pkg.scripts;
  } catch {
    return [];
  }
  if (!scripts || typeof scripts !== 'object') return [];
  const byName = scripts as Record<string, unknown>;
  const manager = detectPackageManager(cwd);
  return KNOWN_SCRIPTS.filter((name) => typeof byName[name] === 'string').map((name) => ({
    name,
    command: `${manager} run ${name}`,
  }));
}
