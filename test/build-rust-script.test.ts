/**
 * scripts/build-rust.mjs without invoking cargo: fingerprint/currentness,
 * clean skips, and the staged metadata contract used by --check.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  buildRust,
  checkRustBinary,
  distBinaryPath,
  distFingerprintPath,
  hashFile,
  sourceFingerprint,
} from '../scripts/build-rust.mjs';

let tempDir: string;

function seedWorkspace(): string {
  const root = join(tempDir, 'repo');
  mkdirSync(join(root, 'crates', 'codeman-core', 'src'), { recursive: true });
  writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["crates/codeman-core"]\n');
  writeFileSync(join(root, 'Cargo.lock'), '# lock\n');
  writeFileSync(join(root, 'crates', 'codeman-core', 'Cargo.toml'), '[package]\nname = "codeman-core"\n');
  writeFileSync(join(root, 'crates', 'codeman-core', 'src', 'main.rs'), 'fn main() {}\n');
  return root;
}

function stageFakeBinary(root: string): string {
  const binary = distBinaryPath(root);
  mkdirSync(join(root, 'dist', 'rust'), { recursive: true });
  writeFileSync(binary, 'fake sidecar');
  chmodSync(binary, 0o755);
  return binary;
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'codeman-build-rust-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('build-rust source fingerprint', () => {
  it('is deterministic and changes when a source file changes', () => {
    const root = seedWorkspace();
    const first = sourceFingerprint(root);
    expect(sourceFingerprint(root)).toBe(first);
    writeFileSync(join(root, 'crates', 'codeman-core', 'src', 'main.rs'), 'fn main() { println!("x"); }\n');
    expect(sourceFingerprint(root)).not.toBe(first);
  });
});

describe('build-rust --check contract', () => {
  it('reports missing, current, then stale as the source moves', () => {
    const root = seedWorkspace();
    expect(checkRustBinary(root)).toMatchObject({ present: false, current: false });

    const binary = stageFakeBinary(root);
    writeFileSync(
      distFingerprintPath(root),
      `${JSON.stringify({ sourceHash: sourceFingerprint(root), binarySha256: hashFile(binary) })}\n`
    );
    expect(checkRustBinary(root)).toMatchObject({ present: true, executable: true, current: true });

    writeFileSync(join(root, 'crates', 'codeman-core', 'src', 'main.rs'), 'fn main() { changed(); }\n');
    expect(checkRustBinary(root)).toMatchObject({ present: true, current: false });
  });

  it('rejects a binary that does not match its recorded hash', () => {
    const root = seedWorkspace();
    const binary = stageFakeBinary(root);
    writeFileSync(
      distFingerprintPath(root),
      `${JSON.stringify({ sourceHash: sourceFingerprint(root), binarySha256: hashFile(binary) })}\n`
    );
    writeFileSync(binary, 'tampered');
    expect(checkRustBinary(root)).toMatchObject({ present: true, current: false });
  });
});

describe('build-rust skips without cargo', () => {
  it('skips when CODEMAN_BUILD_RUST=0', () => {
    const result = buildRust({
      root: seedWorkspace(),
      env: { ...process.env, CODEMAN_BUILD_RUST: '0' },
    });
    expect(result).toEqual({ skipped: true, reason: 'CODEMAN_BUILD_RUST=0' });
  });

  it('skips when cargo is not on PATH', () => {
    const emptyPath = join(tempDir, 'empty-bin');
    mkdirSync(emptyPath);
    const result = buildRust({
      root: seedWorkspace(),
      env: { ...process.env, CODEMAN_BUILD_RUST: '1', PATH: emptyPath },
    });
    expect(result.skipped).toBe(true);
    expect(result.reason).toContain('cargo');
  });
});
