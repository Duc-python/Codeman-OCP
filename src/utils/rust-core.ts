/**
 * @fileoverview Optional Rust sidecar bridge (wave-1 perf POC).
 *
 * The sidecar auto-enables when a binary resolves from the repo/dist layout, is
 * executable, and its ELF/Mach-O/PE header names this platform and
 * architecture. `CODEMAN_RUST_CORE=0|false` opts out; `1|true` opts in even if
 * the binary is missing or incompatible (the job then falls back, which is also
 * the old spawn-failure path). Every failure mode — missing binary, incompatible
 * host, spawn error, non-zero exit, timeout, oversized or malformed stdout,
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
import { accessSync, closeSync, constants, existsSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
/** Enough for an ELF/Mach-O header and a PE whose `e_lfanew` points past 0x80. */
const HEADER_BYTES = 4096;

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

/** One platform/architecture a binary header claims to run on. */
export interface RustCoreBinaryTarget {
  /** Node's `process.platform` spelling (`linux`, `darwin`, `win32`). */
  platform: string;
  /** Node's `process.arch` spelling (`x64`, `arm64`, `ia32`, `arm`). */
  arch: string;
}

function readHeader(file: string): Buffer | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(HEADER_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytes);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // The header was already read or the descriptor is gone.
      }
    }
  }
}

function elfArch(machine: number): string | null {
  switch (machine) {
    case 3:
      return 'ia32';
    case 8:
      return 'mips';
    case 21:
      return 'ppc64';
    case 22:
      return 's390x';
    case 40:
      return 'arm';
    case 62:
      return 'x64';
    case 183:
      return 'arm64';
    case 243:
      return 'riscv64';
    default:
      return null;
  }
}

function parseElf(header: Buffer): RustCoreBinaryTarget[] | null {
  if (header.length < 20 || header.readUInt32BE(0) !== 0x7f454c46) return null;
  const byteOrder = header[5];
  if (byteOrder !== 1 && byteOrder !== 2) return null;
  const machine = byteOrder === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
  const arch = elfArch(machine);
  // Every ELF platform Node ships on is a Unix; the release only builds Linux,
  // so a non-matching arch is the useful answer here.
  return arch ? [{ platform: 'linux', arch }] : null;
}

function machArch(cpuType: number): string | null {
  switch (cpuType) {
    case 7:
      return 'ia32';
    case 12:
      return 'arm';
    case 0x01000007:
      return 'x64';
    case 0x0100000c:
      return 'arm64';
    default:
      return null;
  }
}

function parseMachO(header: Buffer): RustCoreBinaryTarget[] | null {
  if (header.length < 8) return null;
  const magic = header.readUInt32BE(0);
  // Big-endian 0xfeedface/0xfeedfacf; little-endian 0xcefaedfe/0xcffaedfe.
  const littleEndian = magic === 0xcefaedfe || magic === 0xcffaedfe;
  const known = magic === 0xfeedface || magic === 0xfeedfacf || littleEndian;
  if (!known) return null;
  const cpuType = littleEndian ? header.readUInt32LE(4) : header.readUInt32BE(4);
  const arch = machArch(cpuType);
  return arch ? [{ platform: 'darwin', arch }] : null;
}

function parseFatMachO(header: Buffer): RustCoreBinaryTarget[] | null {
  if (header.length < 8) return null;
  const magic = header.readUInt32BE(0);
  // 0xcafebabe / 0xcafebabf are the big-endian fat headers. The byte-swapped
  // variants are vanishingly rare (a fat file written on a little-endian host
  // still uses the big-endian table), so only these are recognised.
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return null;
  const count = header.readUInt32BE(4);
  const stride = magic === 0xcafebabf ? 32 : 20;
  if (count === 0 || count > 32 || header.length < 8 + count * stride) return null;
  const targets: RustCoreBinaryTarget[] = [];
  for (let index = 0; index < count; index++) {
    const arch = machArch(header.readUInt32BE(8 + index * stride));
    if (arch) targets.push({ platform: 'darwin', arch });
  }
  return targets.length > 0 ? targets : null;
}

function parsePe(header: Buffer): RustCoreBinaryTarget[] | null {
  if (header.length < 0x40 || header[0] !== 0x4d || header[1] !== 0x5a) return null; // MZ
  const peOffset = header.readUInt32LE(0x3c);
  if (peOffset + 6 > header.length || header.readUInt32BE(peOffset) !== 0x50450000) return null; // PE\0\0
  const machine = header.readUInt16LE(peOffset + 4);
  const arch =
    machine === 0x014c
      ? 'ia32'
      : machine === 0x8664
        ? 'x64'
        : machine === 0xaa64
          ? 'arm64'
          : machine === 0x01c0 || machine === 0x01c4
            ? 'arm'
            : null;
  return arch ? [{ platform: 'win32', arch }] : null;
}

/**
 * The platform(s) a binary header claims. `null` means the file could not be
 * read, is empty/truncated, or is not one of the formats the sidecar ships as.
 * A universal Mach-O returns every slice, so any matching one makes it
 * compatible.
 */
export function detectRustCoreBinaryTargets(file: string): RustCoreBinaryTarget[] | null {
  const header = readHeader(file);
  if (!header) return null;
  return parseElf(header) ?? parseMachO(header) ?? parseFatMachO(header) ?? parsePe(header);
}

/**
 * Whether `file`'s header names the running platform and architecture.
 *
 * This exists because the npm tarball is built on one runner: `dist/rust`
 * carries whatever host binary that build staged, and an executable file alone
 * is not proof it can run here. An unreadable or unrecognised header is also
 * incompatible for the auto path: enabling it would only guarantee a spawn
 * failure on every job.
 */
export function isRustCoreBinaryCompatible(
  file: string,
  platform: string = process.platform,
  arch: string = process.arch
): boolean {
  if (!isExecutableFile(file)) return false;
  const targets = detectRustCoreBinaryTargets(file);
  return targets !== null && targets.some((target) => target.platform === platform && target.arch === arch);
}

/**
 * Whether the Rust core is enabled.
 *
 * | `CODEMAN_RUST_CORE` | Result                                      |
 * | ------------------- | ------------------------------------------- |
 * | `0` / `false`       | OFF (explicit opt-out)                      |
 * | `1` / `true`        | ON (explicit opt-in; missing/incompatible binary falls back per job) |
 * | unset / empty       | ON only when the resolved binary is present, executable and built for this platform |
 * | anything else       | OFF (a typo cannot silently enable the sidecar) |
 *
 * The unset case is what makes a binary built by `scripts/build-rust.mjs`
 * activate without any environment change; `CODEMAN_RUST_CORE=0` is the
 * reliable kill switch. The header check is deliberately not applied to an
 * explicit `1`: that remains the escape hatch to the per-job spawn fallback.
 */
export function rustCoreEnabled(): boolean {
  const raw = process.env.CODEMAN_RUST_CORE?.trim().toLowerCase();
  if (raw === '0' || raw === 'false') return false;
  if (raw === '1' || raw === 'true') return true;
  if (raw !== undefined && raw !== '') return false;
  const binary = resolveRustCoreBinary();
  return binary !== null && isRustCoreBinaryCompatible(binary);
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
