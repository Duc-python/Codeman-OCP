/**
 * @fileoverview Optional Rust sidecar bridge (wave-1 perf POC).
 *
 * The sidecar auto-enables when a binary resolves from the repo/dist layout and
 * is executable. `CODEMAN_RUST_CORE=0|false` opts out, `1|true` opts in even if
 * the binary is missing (the job then falls back). Every failure mode — missing
 * binary, spawn error, non-zero exit, timeout, oversized or malformed stdout,
 * `ok:false` — returns `null`, and the caller keeps its existing JavaScript
 * path.
 *
 * Protocol: one JSON request on stdin, one JSON response on stdout:
 *   {"op":"scan_transcript","path":"…","limit":100}
 *   {"ok":true,"entries":[…]}
 *
 * @module utils/rust-core
 */

import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

let cachedResolution: { key: string; binary: string | null } | null = null;

/** A regular file the OS will actually try to execute (POSIX exec bit/ACL). */
export function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the Rust core is enabled.
 *
 * | `CODEMAN_RUST_CORE` | Result                                      |
 * | ------------------- | ------------------------------------------- |
 * | `0` / `false`       | OFF (explicit opt-out)                      |
 * | `1` / `true`        | ON (explicit opt-in; a missing binary falls back per job) |
 * | unset / empty       | ON only when the resolved binary is present and executable |
 * | anything else       | OFF (a typo cannot silently enable the sidecar) |
 *
 * The unset case is what makes a binary built by `scripts/build-rust.mjs`
 * activate without any environment change; `CODEMAN_RUST_CORE=0` is the
 * reliable kill switch.
 */
export function rustCoreEnabled(): boolean {
  const raw = process.env.CODEMAN_RUST_CORE?.trim().toLowerCase();
  if (raw === '0' || raw === 'false') return false;
  if (raw === '1' || raw === 'true') return true;
  if (raw !== undefined && raw !== '') return false;
  const binary = resolveRustCoreBinary();
  return binary !== null && isExecutableFile(binary);
}

/**
 * Resolve the sidecar binary from:
 *  1. `CODEMAN_RUST_CORE_BIN` (absolute, or relative to cwd) — tests/ops override;
 *  2. `<repo>/dist/rust/codeman-core` — packaged layout;
 *  3. `<repo>/target/release/codeman-core` — `cargo build --release` workspace;
 *  4. `<repo>/crates/codeman-core/target/release/codeman-core` — standalone build.
 * No `package.json` change is involved. This returns the path whether or not it
 * is executable; auto-activation checks that separately so an explicit
 * `CODEMAN_RUST_CORE=1` still reaches the spawn-failure fallback.
 */
export function resolveRustCoreBinary(): string | null {
  const key = `${process.env.CODEMAN_RUST_CORE_BIN ?? ''}\0${process.cwd()}`;
  if (cachedResolution?.key === key) return cachedResolution.binary;

  const extension = process.platform === 'win32' ? '.exe' : '';
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const override = process.env.CODEMAN_RUST_CORE_BIN;
  // An explicit override is authoritative: a stale repo build must not take
  // over when the operator pointed at a different binary (or a missing one).
  const candidates = override
    ? [path.resolve(override)]
    : [
        path.join(repoRoot, 'dist', 'rust', `codeman-core${extension}`),
        path.join(repoRoot, 'target', 'release', `codeman-core${extension}`),
        path.join(repoRoot, 'crates', 'codeman-core', 'target', 'release', `codeman-core${extension}`),
      ];

  let binary: string | null = null;
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        binary = candidate;
        break;
      }
    } catch {
      // An unreadable candidate is just a miss.
    }
  }
  cachedResolution = { key, binary };
  return binary;
}

/** Test hook: forget a resolved path after changing env/cwd. */
export function resetRustCoreResolution(): void {
  cachedResolution = null;
}

export interface RustJobOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
}

/**
 * Run one sidecar job. Returns the parsed response only when it is a JSON
 * object with `ok: true`; every other outcome is `null` so callers can fall
 * back silently.
 */
export async function runRustCoreJob(
  request: Record<string, unknown>,
  options: RustJobOptions = {}
): Promise<Record<string, unknown> | null> {
  if (!rustCoreEnabled()) return null;
  const binary = resolveRustCoreBinary();
  if (!binary) return null;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

  return await new Promise((resolve) => {
    let settled = false;
    let outputBytes = 0;
    const chunks: Buffer[] = [];
    let timer: NodeJS.Timeout | null = null;

    const finish = (value: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    let child;
    try {
      child = spawn(binary, ['job'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      finish(null);
    }, timeoutMs);

    child.on('error', () => finish(null));
    child.stdout.on('data', (chunk: Buffer) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already gone.
        }
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    // Drain stderr so the child never blocks on a full pipe.
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8').trim()) as unknown;
        if (parsed && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === true) {
          finish(parsed as Record<string, unknown>);
        } else {
          finish(null);
        }
      } catch {
        finish(null);
      }
    });

    try {
      child.stdin.end(`${JSON.stringify(request)}\n`);
    } catch {
      finish(null);
    }
  });
}

/**
 * Parse a JSONL transcript through the sidecar. `limit` mirrors
 * `SubagentWatcher.getTranscript(agentId, limit)`: a positive value keeps the
 * last N entries; anything else keeps all. Returns `null` on any sidecar
 * failure (caller falls back to the JS readFile path).
 */
export async function scanTranscriptWithRust<T = Record<string, unknown>>(
  filePath: string,
  limit?: number,
  options: RustJobOptions = {}
): Promise<T[] | null> {
  if (!rustCoreEnabled()) return null;
  const response = await runRustCoreJob(
    {
      op: 'scan_transcript',
      path: filePath,
      mode: 'entries',
      ...(limit && limit > 0 ? { limit } : {}),
    },
    options
  );
  if (!response || !Array.isArray(response.entries)) return null;
  return response.entries as T[];
}
