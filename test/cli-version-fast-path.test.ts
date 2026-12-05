/**
 * @fileoverview Pins the cold-start module graph, not just the output.
 *
 * `--version` must answer from `package.json` without loading `cli.js`; `--help`
 * may load the command tree but must not load the server/session graph. Wall-clock
 * assertions belong in `scripts/bench/boot.mjs`, so this test asserts WHAT loaded:
 * V8 coverage records every evaluated module in the spawned process.
 *
 * Port: none (spawns the real entry through tsx).
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const ENTRY = join(ROOT, 'src/index.ts');
const TSX_CLI = join(ROOT, 'node_modules/tsx/dist/cli.mjs');
const SRC_DIR = join(ROOT, 'src') + '/';

interface BootRun {
  stdout: string;
  /** Absolute paths of every `src/` module the child evaluated. */
  loaded: string[];
}

/** Run the real entry once with V8 coverage on, and return what it loaded. */
function runWithCoverage(args: string[]): BootRun {
  const coverageDir = mkdtempSync(join(tmpdir(), 'codeman-boot-coverage-'));
  try {
    const stdout = execFileSync(process.execPath, [TSX_CLI, ENTRY, ...args], {
      cwd: ROOT,
      encoding: 'utf-8',
      env: { ...process.env, NODE_V8_COVERAGE: coverageDir },
      timeout: 60_000,
    });

    const loaded = new Set<string>();
    for (const file of readdirSync(coverageDir)) {
      const coverage = JSON.parse(readFileSync(join(coverageDir, file), 'utf-8')) as {
        result?: Array<{ url: string }>;
      };
      for (const script of coverage.result ?? []) {
        if (!script.url.startsWith('file://')) continue;
        const path = fileURLToPath(script.url);
        if (path.startsWith(SRC_DIR)) loaded.add(path);
      }
    }
    return { stdout, loaded: [...loaded] };
  } finally {
    rmSync(coverageDir, { recursive: true, force: true });
  }
}

function packageVersion(): string {
  return (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')) as { version: string }).version;
}

describe('CLI cold-start module graph', () => {
  it('answers --version from package.json without loading cli.js or the session graph', () => {
    const run = runWithCoverage(['--version']);

    expect(run.stdout.trim()).toBe(packageVersion());
    expect(run.loaded).toContain(join(SRC_DIR, 'index.ts'));
    // The fast path's whole point: commander and every command module stay unloaded.
    expect(run.loaded).not.toContain(join(SRC_DIR, 'cli.ts'));
    expect(run.loaded).not.toContain(join(SRC_DIR, 'session-manager.ts'));
  });

  it('--help loads the command tree without the server/session graph', () => {
    const run = runWithCoverage(['--help']);

    expect(run.stdout).toContain('Usage: codeman');
    expect(run.loaded).toContain(join(SRC_DIR, 'cli.ts'));
    // Lazy command actions may not pull these in at registration time.
    expect(run.loaded).not.toContain(join(SRC_DIR, 'session-manager.ts'));
    expect(run.loaded).not.toContain(join(SRC_DIR, 'mcp-server.ts'));
  });
});
