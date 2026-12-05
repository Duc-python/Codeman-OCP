#!/usr/bin/env node
/**
 * Build the optional Rust sidecar and stage it where the server resolves it.
 *
 *   node scripts/build-rust.mjs          # cargo build --release, then copy to dist/rust
 *   node scripts/build-rust.mjs --check  # exit 0 only when the staged binary is current
 *
 * `npm run build` calls this only when cargo is on PATH and `CODEMAN_BUILD_RUST`
 * is not `0`/`false`. The JS build wraps that call so a Rust failure never
 * fails the product build; the server then simply uses its JavaScript path.
 *
 * The staged fingerprint lets `--check` prove the binary came from the current
 * sources. It hashes source contents rather than comparing mtimes, so a fresh
 * checkout (which rewrites mtimes) cannot make an old artifact look current.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CRATE_DIR = path.join('crates', 'codeman-core');
export const FINGERPRINT_NAME = 'codeman-core.fingerprint.json';

export function binaryName(platform = process.platform) {
  return platform === 'win32' ? 'codeman-core.exe' : 'codeman-core';
}

export function distBinaryPath(root = ROOT) {
  return path.join(root, 'dist', 'rust', binaryName());
}

export function distFingerprintPath(root = ROOT) {
  return path.join(root, 'dist', 'rust', FINGERPRINT_NAME);
}

function listSourceFiles(root) {
  const files = [
    path.join(root, 'Cargo.toml'),
    path.join(root, 'Cargo.lock'),
    path.join(root, CRATE_DIR, 'Cargo.toml'),
  ];
  const sourceDir = path.join(root, CRATE_DIR, 'src');
  const walk = (directory) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  walk(sourceDir);
  return files.filter((file) => existsSync(file)).sort();
}

/** Content hash of the Rust workspace inputs the sidecar binary is built from. */
export function sourceFingerprint(root = ROOT) {
  const hash = createHash('sha256');
  for (const file of listSourceFiles(root)) {
    hash.update(path.relative(root, file).split(path.sep).join('/'));
    hash.update('\0');
    hash.update(readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function hashFile(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function safeHashFile(file) {
  try {
    return hashFile(file);
  } catch {
    return null;
  }
}

function isExecutableFile(file) {
  try {
    if (!statSync(file).isFile()) return false;
    if (process.platform === 'win32') return true;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readFingerprint(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed?.sourceHash !== 'string' || typeof parsed?.binarySha256 !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Whether `dist/rust/codeman-core` is present, executable and matches both the
 * current sources and the binary that was staged with them.
 */
export function checkRustBinary(root = ROOT) {
  const binary = distBinaryPath(root);
  const fingerprint = distFingerprintPath(root);
  const present = existsSync(binary);
  const executable = present && isExecutableFile(binary);
  const expectedSourceHash = sourceFingerprint(root);
  const recorded = readFingerprint(fingerprint);
  const actualBinaryHash = present ? safeHashFile(binary) : null;
  const current =
    present &&
    executable &&
    recorded !== null &&
    recorded.sourceHash === expectedSourceHash &&
    recorded.binarySha256 === actualBinaryHash;
  return {
    binary,
    fingerprint,
    present,
    executable,
    current,
    expectedSourceHash,
    recorded,
    actualBinaryHash,
  };
}

export function cargoAvailable(env = process.env) {
  const result = spawnSync('cargo', ['--version'], { stdio: 'ignore', env });
  return !result.error && result.status === 0;
}

/**
 * Build and stage the sidecar. Returns `{ skipped }` when disabled or cargo is
 * absent, `{ ok: false }` when cargo failed, and `{ ok: true }` on success.
 * The caller decides whether a failure is fatal; `scripts/build.mjs` treats it
 * as non-fatal.
 */
export function buildRust({ root = ROOT, env = process.env } = {}) {
  const mode = env.CODEMAN_BUILD_RUST?.trim().toLowerCase();
  if (mode === '0' || mode === 'false') {
    return { skipped: true, reason: 'CODEMAN_BUILD_RUST=0' };
  }
  if (!cargoAvailable(env)) {
    return { skipped: true, reason: 'cargo not found on PATH' };
  }

  const manifest = path.join(root, 'Cargo.toml');
  const build = spawnSync('cargo', ['build', '--release', '--manifest-path', manifest], {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  if (build.error) return { skipped: false, ok: false, reason: build.error.message };
  if (build.status !== 0) return { skipped: false, ok: false, reason: `cargo build exited ${build.status}` };

  const built = path.join(root, 'target', 'release', binaryName());
  if (!existsSync(built)) return { skipped: false, ok: false, reason: `cargo did not produce ${built}` };

  const destination = distBinaryPath(root);
  mkdirSync(path.dirname(destination), { recursive: true });
  const binaryTemp = `${destination}.tmp-${process.pid}`;
  copyFileSync(built, binaryTemp);
  chmodSync(binaryTemp, 0o755);
  try {
    renameSync(binaryTemp, destination);
  } catch {
    // Windows cannot rename over an existing file.
    rmSync(destination, { force: true });
    renameSync(binaryTemp, destination);
  }

  const metadata = {
    binary: path.basename(destination),
    builtAt: new Date().toISOString(),
    sourceHash: sourceFingerprint(root),
    binarySha256: hashFile(destination),
  };
  const fingerprint = distFingerprintPath(root);
  const fingerprintTemp = `${fingerprint}.tmp-${process.pid}`;
  writeFileSync(fingerprintTemp, `${JSON.stringify(metadata, null, 2)}\n`);
  try {
    renameSync(fingerprintTemp, fingerprint);
  } catch {
    rmSync(fingerprint, { force: true });
    renameSync(fingerprintTemp, fingerprint);
  }
  return { skipped: false, ok: true, binary: destination, fingerprint, metadata };
}

function checkReason(status) {
  if (!status.present) return 'missing';
  if (!status.executable) return 'not executable';
  if (!status.recorded) return 'no build fingerprint';
  if (status.recorded.sourceHash !== status.expectedSourceHash) return 'stale (sources changed)';
  if (status.recorded.binarySha256 !== status.actualBinaryHash) return 'binary does not match its fingerprint';
  return 'current';
}

export function main(argv = process.argv.slice(2)) {
  const help = argv.includes('--help') || argv.includes('-h');
  if (help) {
    console.log('Usage: node scripts/build-rust.mjs [--check]');
    console.log('  --check  report whether dist/rust/codeman-core is present and current (exit 1 if not)');
    return 0;
  }

  if (argv.includes('--check')) {
    const status = checkRustBinary();
    const reason = checkReason(status);
    const relative = path.relative(ROOT, status.binary);
    console.log(`[rust] ${relative}: ${reason}`);
    if (status.present && !status.current) {
      console.error('[rust] rebuild with: node scripts/build-rust.mjs');
    }
    return status.current ? 0 : 1;
  }

  const result = buildRust();
  if (result.skipped) {
    console.log(`[rust] skipped: ${result.reason}. The JS build is unaffected.`);
    return 0;
  }
  if (!result.ok) {
    console.error(`[rust] build failed: ${result.reason}`);
    return 1;
  }
  console.log(`[rust] staged ${path.relative(ROOT, result.binary)}`);
  return 0;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main();
}
