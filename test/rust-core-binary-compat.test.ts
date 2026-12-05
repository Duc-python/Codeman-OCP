/**
 * The npm tarball is built on one runner and carries that runner's sidecar, so
 * auto-activation must reject a binary whose header names another platform or
 * architecture before any job is spawned. Explicit `CODEMAN_RUST_CORE=1` keeps
 * the old per-job spawn-failure fallback.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  detectRustCoreBinaryTargets,
  isRustCoreBinaryCompatible,
  resetRustCoreResolution,
  rustCoreEnabled,
  scanTranscriptWithRust,
} from '../src/utils/rust-core.js';
import {
  currentPlatformHeader,
  elfHeader,
  fatMachOHeader,
  machOHeader,
  peHeader,
  writeHeaderFixture,
} from './_binary-header-fixtures.js';

const previousEnabled = process.env.CODEMAN_RUST_CORE;
const previousBinary = process.env.CODEMAN_RUST_CORE_BIN;

let tempDir: string;

function restoreEnv(): void {
  if (previousEnabled === undefined) delete process.env.CODEMAN_RUST_CORE;
  else process.env.CODEMAN_RUST_CORE = previousEnabled;
  if (previousBinary === undefined) delete process.env.CODEMAN_RUST_CORE_BIN;
  else process.env.CODEMAN_RUST_CORE_BIN = previousBinary;
  resetRustCoreResolution();
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'codeman-rust-compat-'));
  delete process.env.CODEMAN_RUST_CORE;
  delete process.env.CODEMAN_RUST_CORE_BIN;
  resetRustCoreResolution();
});

afterEach(() => {
  restoreEnv();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('binary header detection', () => {
  it('reads Linux ELF machine types in both byte orders', () => {
    expect(detectRustCoreBinaryTargets(writeHeaderFixture(tempDir, 'linux-x64', elfHeader('x64')))).toEqual([
      { platform: 'linux', arch: 'x64' },
    ]);
    expect(detectRustCoreBinaryTargets(writeHeaderFixture(tempDir, 'linux-arm64', elfHeader('arm64')))).toEqual([
      { platform: 'linux', arch: 'arm64' },
    ]);
    expect(detectRustCoreBinaryTargets(writeHeaderFixture(tempDir, 'linux-x64-be', elfHeader('x64', true)))).toEqual([
      { platform: 'linux', arch: 'x64' },
    ]);
  });

  it('reads a thin macOS Mach-O', () => {
    expect(detectRustCoreBinaryTargets(writeHeaderFixture(tempDir, 'macos-arm64', machOHeader('arm64')))).toEqual([
      { platform: 'darwin', arch: 'arm64' },
    ]);
    expect(detectRustCoreBinaryTargets(writeHeaderFixture(tempDir, 'macos-x64', machOHeader('x64')))).toEqual([
      { platform: 'darwin', arch: 'x64' },
    ]);
  });

  it('reads every slice of a universal macOS binary', () => {
    const file = writeHeaderFixture(tempDir, 'macos-universal', fatMachOHeader(['x64', 'arm64']));
    expect(detectRustCoreBinaryTargets(file)).toEqual([
      { platform: 'darwin', arch: 'x64' },
      { platform: 'darwin', arch: 'arm64' },
    ]);
  });

  it('reads a Windows PE machine field', () => {
    expect(detectRustCoreBinaryTargets(writeHeaderFixture(tempDir, 'win-x64.exe', peHeader('x64')))).toEqual([
      { platform: 'win32', arch: 'x64' },
    ]);
  });

  it('returns null for truncated, empty and unrecognised files', () => {
    expect(
      detectRustCoreBinaryTargets(writeHeaderFixture(tempDir, 'truncated', elfHeader('x64').subarray(0, 6)))
    ).toBeNull();
    expect(detectRustCoreBinaryTargets(writeHeaderFixture(tempDir, 'empty', Buffer.alloc(0)))).toBeNull();
    expect(
      detectRustCoreBinaryTargets(
        writeHeaderFixture(tempDir, 'text', Buffer.from('#!/usr/bin/env node\nprocess.exit(0);\n'))
      )
    ).toBeNull();
    expect(detectRustCoreBinaryTargets(join(tempDir, 'absent'))).toBeNull();
  });
});

describe('isRustCoreBinaryCompatible', () => {
  it('matches only the platform and architecture in the header', () => {
    const linuxX64 = writeHeaderFixture(tempDir, 'linux-x64', elfHeader('x64'));
    expect(isRustCoreBinaryCompatible(linuxX64, 'linux', 'x64')).toBe(true);
    expect(isRustCoreBinaryCompatible(linuxX64, 'linux', 'arm64')).toBe(false);
    expect(isRustCoreBinaryCompatible(linuxX64, 'darwin', 'x64')).toBe(false);
    expect(isRustCoreBinaryCompatible(linuxX64, 'win32', 'x64')).toBe(false);

    const macArm = writeHeaderFixture(tempDir, 'mac-arm', machOHeader('arm64'));
    expect(isRustCoreBinaryCompatible(macArm, 'darwin', 'arm64')).toBe(true);
    expect(isRustCoreBinaryCompatible(macArm, 'darwin', 'x64')).toBe(false);

    const winX64 = writeHeaderFixture(tempDir, 'win-x64.exe', peHeader('x64'));
    expect(isRustCoreBinaryCompatible(winX64, 'win32', 'x64')).toBe(true);
    expect(isRustCoreBinaryCompatible(winX64, 'linux', 'x64')).toBe(false);
  });

  it('accepts a universal binary on either macOS architecture', () => {
    const universal = writeHeaderFixture(tempDir, 'mac-universal', fatMachOHeader(['x64', 'arm64']));
    expect(isRustCoreBinaryCompatible(universal, 'darwin', 'x64')).toBe(true);
    expect(isRustCoreBinaryCompatible(universal, 'darwin', 'arm64')).toBe(true);
    expect(isRustCoreBinaryCompatible(universal, 'linux', 'x64')).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('rejects a non-executable file before reading it', () => {
    const file = writeHeaderFixture(tempDir, 'plain', currentPlatformHeader());
    chmodSync(file, 0o644);
    expect(isRustCoreBinaryCompatible(file)).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('auto-activation with a foreign binary', () => {
  it('stays on when the header matches this host', () => {
    process.env.CODEMAN_RUST_CORE_BIN = writeHeaderFixture(tempDir, 'host', currentPlatformHeader());
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(true);
  });

  it('stays off when the header names another platform', () => {
    const foreign = process.platform === 'linux' ? machOHeader('arm64') : elfHeader('arm64');
    process.env.CODEMAN_RUST_CORE_BIN = writeHeaderFixture(tempDir, 'foreign', foreign);
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(false);
  });

  it('stays off for an executable with no recognised header', () => {
    const file = join(tempDir, 'script.mjs');
    writeFileSync(file, '#!/usr/bin/env node\nprocess.exit(0);\n');
    chmodSync(file, 0o755);
    process.env.CODEMAN_RUST_CORE_BIN = file;
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(false);
  });

  it('explicit CODEMAN_RUST_CORE=1 still enables the old spawn-failure fallback', () => {
    process.env.CODEMAN_RUST_CORE = '1';
    process.env.CODEMAN_RUST_CORE_BIN = writeHeaderFixture(tempDir, 'foreign', elfHeader('ia32'));
    resetRustCoreResolution();
    expect(rustCoreEnabled()).toBe(true);
  });

  it('returns null without spawning an incompatible executable', async () => {
    const marker = join(tempDir, 'spawned');
    const script = join(tempDir, 'spawn-marker.mjs');
    writeFileSync(script, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');\n`);
    chmodSync(script, 0o755);
    process.env.CODEMAN_RUST_CORE_BIN = script;
    resetRustCoreResolution();

    expect(await scanTranscriptWithRust('/tmp/does-not-matter')).toBeNull();
    expect(existsSync(marker)).toBe(false);
  });
});
