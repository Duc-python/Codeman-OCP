/**
 * Exact-parity and fallback tests for the wave-2 Rust file walk.
 *
 * Parity is asserted through the real route: the same request is injected once
 * with `CODEMAN_RUST_CORE` off (the untouched JS walk) and once with the Rust
 * sidecar, and the full `data` payloads must be byte-identical — path spelling,
 * order, counts and `truncated` included.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createRouteTestHarness, type RouteTestHarness } from './routes/_route-test-utils.js';
import { registerFileRoutes } from '../src/web/routes/file-routes.js';
import { resetRustCoreResolution } from '../src/utils/rust-core.js';
import { searchFilesWithRust } from '../src/utils/rust-file-walk.js';

const realBinary = join(process.cwd(), 'target', 'release', 'codeman-core');
const previousEnabled = process.env.CODEMAN_RUST_CORE;
const previousBinary = process.env.CODEMAN_RUST_CORE_BIN;

let tempDir: string;

function fakeSidecar(name: string, body: string): string {
  const file = join(tempDir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

function restoreEnv(): void {
  if (previousEnabled === undefined) delete process.env.CODEMAN_RUST_CORE;
  else process.env.CODEMAN_RUST_CORE = previousEnabled;
  if (previousBinary === undefined) delete process.env.CODEMAN_RUST_CORE_BIN;
  else process.env.CODEMAN_RUST_CORE_BIN = previousBinary;
  resetRustCoreResolution();
}

function seedTree(root: string): void {
  mkdirSync(join(root, 'src', 'deep', 'nested'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(root, 'README.md'), '#\n');
  writeFileSync(join(root, 'src', 'widget.ts'), 'x\n');
  writeFileSync(join(root, 'src', 'deep', 'nested', 'widget-test.ts'), 'x\n');
  writeFileSync(join(root, 'node_modules', 'pkg', 'widget.ts'), 'x\n');
  writeFileSync(join(root, '.hidden-widget.ts'), 'x\n');
}

async function harnessFor(workingDir: string): Promise<RouteTestHarness> {
  const harness = await createRouteTestHarness(registerFileRoutes);
  harness.ctx._session.workingDir = workingDir;
  return harness;
}

async function requestData(harness: RouteTestHarness, query: string, depth = 5): Promise<unknown> {
  const url = `/api/sessions/${harness.ctx._sessionId}/files?depth=${depth}&q=${encodeURIComponent(query)}`;
  const response = await harness.app.inject({ method: 'GET', url });
  expect(response.statusCode).toBe(200);
  return (JSON.parse(response.body) as { data: unknown }).data;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'codeman-rust-walk-'));
});

afterEach(() => {
  restoreEnv();
  rmSync(tempDir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('rust file walk fallback', () => {
  it('falls back silently on missing/spawn errors, non-zero exit, malformed stdout and ok:false', async () => {
    const root = join(tempDir, 'workspace');
    seedTree(root);
    const harness = await harnessFor(root);
    try {
      // Explicit off: with a staged binary present, an unset flag now auto-enables.
      process.env.CODEMAN_RUST_CORE = '0';
      delete process.env.CODEMAN_RUST_CORE_BIN;
      resetRustCoreResolution();
      const baseline = await requestData(harness, 'widget');

      const notExecutable = join(tempDir, 'not-executable.mjs');
      writeFileSync(notExecutable, '#!/usr/bin/env node\n');
      chmodSync(notExecutable, 0o644);

      const cases: Array<{ name: string; binary?: string }> = [
        { name: 'missing', binary: join(tempDir, 'absent') },
        { name: 'spawn-error', binary: notExecutable },
        {
          name: 'non-zero',
          binary: fakeSidecar('exit.mjs', 'process.exit(4);'),
        },
        {
          name: 'malformed',
          binary: fakeSidecar('garbage.mjs', "process.stdout.write('not json');"),
        },
        {
          name: 'ok:false',
          binary: fakeSidecar('not-ok.mjs', "process.stdout.write(JSON.stringify({ ok: false, error: 'nope' }));"),
        },
        {
          name: 'malformed-shape',
          binary: fakeSidecar(
            'shape.mjs',
            'process.stdout.write(JSON.stringify({ ok: true, matches: [{ name: 1 }], totalFiles: 0, totalDirectories: 0, truncated: false, matchCount: 1 }));'
          ),
        },
      ];

      for (const testCase of cases) {
        process.env.CODEMAN_RUST_CORE = '1';
        if (testCase.binary) process.env.CODEMAN_RUST_CORE_BIN = testCase.binary;
        else delete process.env.CODEMAN_RUST_CORE_BIN;
        resetRustCoreResolution();
        expect(await requestData(harness, 'widget'), testCase.name).toEqual(baseline);
      }
    } finally {
      await harness.app.close();
    }
  });

  it('times out and returns null from the helper', async () => {
    process.env.CODEMAN_RUST_CORE = '1';
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar('slow.mjs', 'setTimeout(() => {}, 5000);');
    resetRustCoreResolution();
    const result = await searchFilesWithRust(
      {
        root: tempDir,
        displayRoot: tempDir,
        query: 'x',
        maxDepth: 5,
        maxFiles: 5000,
        maxMatches: 1000,
        includeHidden: false,
        excludeDirs: [],
      },
      { timeoutMs: 100 }
    );
    expect(result).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32' || !existsSync(realBinary))('rust file walk exact parity', () => {
  beforeEach(() => {
    process.env.CODEMAN_RUST_CORE = '1';
    process.env.CODEMAN_RUST_CORE_BIN = realBinary;
    resetRustCoreResolution();
  });

  async function expectParity(workingDir: string, query: string, depth = 5): Promise<void> {
    const harness = await harnessFor(workingDir);
    try {
      process.env.CODEMAN_RUST_CORE = '0';
      resetRustCoreResolution();
      const jsData = await requestData(harness, query, depth);
      const jsJson = JSON.stringify(jsData);

      process.env.CODEMAN_RUST_CORE = '1';
      process.env.CODEMAN_RUST_CORE_BIN = realBinary;
      resetRustCoreResolution();
      const rustData = await requestData(harness, query, depth);
      const rustJson = JSON.stringify(rustData);

      interface WalkData {
        matches: Array<{ name: string; path: string; type: string }>;
        truncated: boolean;
        totalFiles: number;
        totalDirectories: number;
        matchCount: number;
      }
      const js = jsData as WalkData;
      const rust = rustData as WalkData;
      const firstDiff = js.matches.findIndex(
        (match, index) => JSON.stringify(match) !== JSON.stringify(rust.matches[index])
      );
      const detail =
        firstDiff >= 0
          ? `first diff at ${firstDiff}/${js.matches.length} vs ${rust.matches.length}: ` +
            `js=${JSON.stringify(js.matches[firstDiff])} rust=${JSON.stringify(rust.matches[firstDiff])}`
          : `matches equal (${js.matches.length}), totals js=${js.totalFiles}/${js.totalDirectories} ` +
            `rust=${rust.totalFiles}/${rust.totalDirectories}, truncated js=${js.truncated} rust=${rust.truncated}`;
      expect(rustJson, `${workingDir} q=${query} depth=${depth}: ${detail}`).toBe(jsJson);
      expect(rust.truncated).toBe(js.truncated);
    } finally {
      await harness.app.close();
    }
  }

  it('matches this repo for file-query, package.json and *.test.ts', async () => {
    const repoRoot = process.cwd();
    await expectParity(repoRoot, 'file-query');
    await expectParity(repoRoot, 'package.json');
    await expectParity(repoRoot, '*.test.ts');
  }, 60_000);

  it('matches a bounded node_modules sample for package.json and *.test.ts', async () => {
    const nodeModules = join(process.cwd(), 'node_modules');
    if (!existsSync(nodeModules)) return;
    await expectParity(nodeModules, 'package.json', 2);
    const vitestDir = join(nodeModules, 'vitest');
    if (existsSync(vitestDir)) await expectParity(vitestDir, '*.test.ts');
  }, 120_000);
});
