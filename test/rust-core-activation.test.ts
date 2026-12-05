/**
 * Activation rules for the optional Rust sidecar.
 *
 * Unset/empty now means "on when a built binary is present and executable";
 * `0`/`false` is the explicit kill switch and `1`/`true` is the explicit
 * opt-in. The two job helpers are exercised through auto-activation so this
 * covers the wiring, not just the predicate.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  resetRustCoreResolution,
  resolveRustCoreBinary,
  rustCoreEnabled,
  scanTranscriptWithRust,
} from '../src/utils/rust-core.js';
import { searchFilesWithRust } from '../src/utils/rust-file-walk.js';
import { currentPlatformHeader, writeHeaderFixture } from './_binary-header-fixtures.js';

const previousEnabled = process.env.CODEMAN_RUST_CORE;
const previousBinary = process.env.CODEMAN_RUST_CORE_BIN;
const distBinary = join(
  process.cwd(),
  'dist',
  'rust',
  process.platform === 'win32' ? 'codeman-core.exe' : 'codeman-core'
);

let tempDir: string;

function sidecar(name: string, body: string): string {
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

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'codeman-rust-activation-'));
  delete process.env.CODEMAN_RUST_CORE;
  delete process.env.CODEMAN_RUST_CORE_BIN;
  resetRustCoreResolution();
});

afterEach(() => {
  restoreEnv();
  rmSync(tempDir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('rust core activation states', () => {
  it.each(['0', 'false', 'FALSE'])('explicit off (%s) wins over an executable binary', (value) => {
    process.env.CODEMAN_RUST_CORE = value;
    process.env.CODEMAN_RUST_CORE_BIN = sidecar('off.mjs', 'process.exit(0);');
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(false);
  });

  it.each(['1', 'true', 'TRUE'])('explicit on (%s) wins even when the binary is missing', (value) => {
    process.env.CODEMAN_RUST_CORE = value;
    process.env.CODEMAN_RUST_CORE_BIN = join(tempDir, 'absent');
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(true);
  });

  it('unset enables auto-activation when the resolved binary is executable and compatible', () => {
    process.env.CODEMAN_RUST_CORE_BIN = writeHeaderFixture(tempDir, 'auto', currentPlatformHeader());
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(true);
  });

  it('unset stays off when the resolved binary is missing', () => {
    process.env.CODEMAN_RUST_CORE_BIN = join(tempDir, 'absent');
    resetRustCoreResolution();
    expect(resolveRustCoreBinary()).toBeNull();
    expect(rustCoreEnabled()).toBe(false);
  });

  it('unset stays off when the resolved binary is not executable', () => {
    const file = join(tempDir, 'plain.mjs');
    writeFileSync(file, '#!/usr/bin/env node\n');
    chmodSync(file, 0o644);
    process.env.CODEMAN_RUST_CORE_BIN = file;
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(false);
  });

  it('unknown values stay off so a typo cannot enable the sidecar', () => {
    process.env.CODEMAN_RUST_CORE = 'yes';
    process.env.CODEMAN_RUST_CORE_BIN = sidecar('typo.mjs', 'process.exit(0);');
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(false);
  });

  it('an empty value behaves like unset', () => {
    process.env.CODEMAN_RUST_CORE = '';
    process.env.CODEMAN_RUST_CORE_BIN = writeHeaderFixture(tempDir, 'empty', currentPlatformHeader());
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(true);
  });

  it('explicit opt-in runs the transcript job with a headerless stand-in', async () => {
    process.env.CODEMAN_RUST_CORE = '1';
    process.env.CODEMAN_RUST_CORE_BIN = sidecar(
      'transcript-auto.mjs',
      `process.stdin.resume();
       process.stdin.on('end', () => {
         process.stdout.write(JSON.stringify({ ok: true, entries: [{ type: 'auto' }] }));
       });`
    );
    resetRustCoreResolution();
    expect(await scanTranscriptWithRust('/tmp/does-not-matter')).toEqual([{ type: 'auto' }]);
  });

  it('explicit opt-in runs the file-search job with a headerless stand-in', async () => {
    process.env.CODEMAN_RUST_CORE = '1';
    process.env.CODEMAN_RUST_CORE_BIN = sidecar(
      'walk-auto.mjs',
      `process.stdin.resume();
       process.stdin.on('end', () => {
         process.stdout.write(JSON.stringify({
           ok: true,
           matches: [{ name: 'needle.txt', path: 'needle.txt', type: 'file', size: 1, extension: 'txt' }],
           totalFiles: 1,
           totalDirectories: 0,
           truncated: false,
           matchCount: 1
         }));
       });`
    );
    resetRustCoreResolution();
    const result = await searchFilesWithRust({
      root: tempDir,
      displayRoot: tempDir,
      query: 'needle',
      maxDepth: 5,
      maxFiles: 5000,
      maxMatches: 1000,
      includeHidden: false,
      excludeDirs: [],
    });
    expect(result).toMatchObject({ matchCount: 1, totalFiles: 1, truncated: false });
    expect(result?.matches[0]).toMatchObject({ name: 'needle.txt', path: 'needle.txt', type: 'file' });
  });
});

describe.skipIf(process.platform === 'win32' || !existsSync(distBinary))(
  'binary staged by scripts/build-rust.mjs',
  () => {
    it('activates both features with no environment variable', async () => {
      delete process.env.CODEMAN_RUST_CORE;
      delete process.env.CODEMAN_RUST_CORE_BIN;
      resetRustCoreResolution();
      expect(rustCoreEnabled()).toBe(true);

      const transcript = join(tempDir, 'agent-auto.jsonl');
      writeFileSync(transcript, '{"type":"user"}\n{"type":"assistant"}\n');
      const entries = await scanTranscriptWithRust(transcript);
      expect(entries?.map((entry) => (entry as { type?: string }).type)).toEqual(['user', 'assistant']);

      const root = join(tempDir, 'workspace');
      mkdirSync(root);
      writeFileSync(join(root, 'needle.txt'), 'x\n');
      const result = await searchFilesWithRust({
        root,
        displayRoot: root,
        query: 'needle',
        maxDepth: 5,
        maxFiles: 5000,
        maxMatches: 1000,
        includeHidden: false,
        excludeDirs: [],
      });
      expect(result?.matches.map((match) => match.path)).toContain('needle.txt');
    });
  }
);
