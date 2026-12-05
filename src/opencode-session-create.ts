/**
 * @fileoverview Mint an OpenCode session the way OpenCode's own server does.
 *
 * A session whose id is supplied by the caller (`opencode --session ses_<id>`)
 * is created CLIENT-side. On OpenCode's free tier such a session is rejected by
 * the model gateway with `FreeUsageLimitError` before the first reply, no matter
 * which proxy carries the request. A session created by the server itself (no
 * `--session`, or `POST /api/session`) gets a real id and works; resuming that
 * same id later also works.
 *
 * Codeman therefore asks a private standalone server to create the session
 * before the TUI attaches to it. The call only writes the session row — it does
 * not send a prompt, select a model or spend a free message.
 *
 * @module opencode-session-create
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { resolveOpenCodeDir } from './utils/opencode-cli-resolver.js';

/** OpenCode's server-generated ids look like `ses_<base62>` (no dashes). */
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]+$/;

export interface CreateOpenCodeSessionOptions {
  /** Directory the conversation belongs to (the session's working directory). */
  cwd: string;
  /** Extra environment for the private server; merged over `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Hard cap on the whole `opencode api` call. */
  timeoutMs?: number;
}

/** The argv that creates a session without a prompt. Exported for tests. */
export function buildOpenCodeSessionCreateArgs(): string[] {
  return ['--standalone', 'api', 'POST', '/api/session', '-d', '{}'];
}

function sessionIdFrom(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const data = (value as { data?: unknown }).data;
  if (!data || typeof data !== 'object') return null;
  const id = (data as { id?: unknown }).id;
  return typeof id === 'string' && OPENCODE_SESSION_ID.test(id) ? id : null;
}

/**
 * Parse `opencode api POST /api/session` output. The CLI prints one JSON object,
 * but logs/pretty-printing are tolerated: the whole document is tried first, then
 * every line that looks like JSON.
 */
export function parseOpenCodeSessionId(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = sessionIdFrom(JSON.parse(trimmed));
    if (parsed) return parsed;
  } catch {
    /* not a single JSON document; fall through to line-by-line */
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const candidate = line.trim();
    if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue;
    try {
      const parsed = sessionIdFrom(JSON.parse(candidate));
      if (parsed) return parsed;
    } catch {
      /* log line, not the response */
    }
  }
  return null;
}

/**
 * Create a server-owned OpenCode session and return its id, or `null` when the
 * CLI cannot be resolved / the API call fails. Callers fall back to the legacy
 * client-minted id so a launch never dies because of this probe.
 */
export async function createOpenCodeSessionId(options: CreateOpenCodeSessionOptions): Promise<string | null> {
  // Unit/route tests must never reach the developer's real OpenCode server or
  // database. The parsing contract is tested directly; call sites mock this.
  if (process.env.VITEST) return null;

  const dir = resolveOpenCodeDir();
  if (!dir) {
    console.warn('[OpenCode] Cannot pre-create a session: CLI directory not resolved');
    return null;
  }
  const binary = path.join(dir, process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    // The call only writes a row. Do not fetch the catalog, update the CLI or
    // paint server logs into the caller's stdout.
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_LOG_LEVEL: options.env?.OPENCODE_LOG_LEVEL ?? 'error',
  };
  const timeoutMs = options.timeoutMs ?? 20_000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (id: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(id);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(binary, buildOpenCodeSessionCreateArgs(), {
        cwd: options.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
      });
    } catch (error) {
      console.warn(`[OpenCode] Session pre-create failed to spawn: ${String(error)}`);
      finish(null);
      return;
    }

    const MAX_CAPTURE = 512 * 1024;
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      console.warn(`[OpenCode] Session pre-create error: ${String(error)}`);
      finish(null);
    });
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = stderr.trim().replace(/\s+/g, ' ').slice(0, 200);
        console.warn(`[OpenCode] Session pre-create exited ${code ?? 'signal'}${detail ? `: ${detail}` : ''}`);
        finish(null);
        return;
      }
      const id = parseOpenCodeSessionId(stdout);
      if (!id) {
        const detail = stdout.trim().replace(/\s+/g, ' ').slice(0, 200);
        console.warn(`[OpenCode] Session pre-create returned no id${detail ? `: ${detail}` : ''}`);
      }
      finish(id);
    });
  });
}
