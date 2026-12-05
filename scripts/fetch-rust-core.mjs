#!/usr/bin/env node
/**
 * Fetch the codeman-core release asset for this platform and stage it where the
 * server resolves it (`dist/rust/codeman-core`, `.exe` on Windows).
 *
 *   node scripts/fetch-rust-core.mjs
 *   node scripts/fetch-rust-core.mjs --tag codeman@1.52.1
 *   node scripts/fetch-rust-core.mjs --url <binary-url> --fingerprint-url <json-url>
 *
 * The default is the `codeman@<package version>` GitHub release. Assets are
 * published by `.github/workflows/release.yml` as
 * `codeman-core-<os>-<arch>` plus a `.fingerprint.json` companion. The
 * fingerprint's SHA-256 is checked against the downloaded bytes before anything
 * is written; the binary and fingerprint are then staged through temp files and
 * renames, with mode 0755.
 *
 * There is deliberately no postinstall hook: `npm install` never downloads or
 * executes a sidecar. Run this manually, or let an installer call it.
 *
 * No dependencies outside Node's standard library.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_REPO = 'Duc-python/Codeman-OCP';
export const FINGERPRINT_NAME = 'codeman-core.fingerprint.json';
const HEX64 = /^[0-9a-f]{64}$/i;

/** Node platform -> release asset OS segment. Windows is `win`, not `win32`. */
const ASSET_OS = { linux: 'linux', darwin: 'macos', win32: 'win' };

/**
 * The five combinations `.github/workflows/release.yml` publishes. Keep in sync
 * with its `rust-core` matrix; a platform outside this set has no downloadable
 * asset and the caller is told to build locally instead.
 */
const RELEASE_TARGETS = new Set(['linux-x64', 'linux-arm64', 'macos-arm64', 'macos-x64', 'win-x64']);

export function releaseTag(version) {
  return `codeman@${version}`;
}

/** `codeman-core-<os>-<arch>`, or null when no release asset is published. */
export function platformAssetName(platform = process.platform, arch = process.arch) {
  const os = ASSET_OS[platform];
  if (!os) return null;
  if (arch !== 'x64' && arch !== 'arm64') return null;
  const target = `${os}-${arch}`;
  return RELEASE_TARGETS.has(target) ? `codeman-core-${target}` : null;
}

export function binaryName(platform = process.platform) {
  return platform === 'win32' ? 'codeman-core.exe' : 'codeman-core';
}

export function packageVersion(root = ROOT) {
  const parsed = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (typeof parsed.version !== 'string' || !parsed.version) throw new Error('package.json has no version');
  return parsed.version;
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The build fingerprint contract written by `scripts/build-rust.mjs`. Throws
 * with a specific reason rather than staging a binary whose bytes cannot be
 * tied to the published metadata.
 */
export function validateFingerprint(metadata, platform = process.platform) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('fingerprint is not a JSON object');
  }
  const expectedBinary = binaryName(platform);
  if (typeof metadata.binary !== 'string' || !metadata.binary) {
    throw new Error('fingerprint has no binary name');
  }
  if (metadata.binary !== expectedBinary) {
    throw new Error(`fingerprint names ${metadata.binary}, expected ${expectedBinary}`);
  }
  if (typeof metadata.sourceHash !== 'string' || !HEX64.test(metadata.sourceHash)) {
    throw new Error('fingerprint sourceHash is not a 64-character SHA-256 hex string');
  }
  if (typeof metadata.binarySha256 !== 'string' || !HEX64.test(metadata.binarySha256)) {
    throw new Error('fingerprint binarySha256 is not a 64-character SHA-256 hex string');
  }
  return metadata;
}

/** Verify the downloaded bytes against the fingerprint, returning their digest. */
export function verifyBinary(metadata, bytes, platform = process.platform) {
  validateFingerprint(metadata, platform);
  const digest = sha256(bytes);
  if (digest !== metadata.binarySha256.toLowerCase()) {
    throw new Error(`binary SHA-256 ${digest} does not match fingerprint ${metadata.binarySha256}`);
  }
  return digest;
}

function replaceFile(tempFile, destination) {
  try {
    renameSync(tempFile, destination);
  } catch {
    // Windows cannot rename over an existing file.
    rmSync(destination, { force: true });
    renameSync(tempFile, destination);
  }
}

/**
 * Write a verified binary and its fingerprint into `<root>/dist/rust`. The
 * binary is written to a sibling temp file, chmodded, and renamed into place;
 * the fingerprint is staged the same way. Nothing is written on a verification
 * failure.
 */
export function stageVerifiedBinary({ root = ROOT, platform = process.platform, bytes, metadata }) {
  const digest = verifyBinary(metadata, bytes, platform);
  const destination = path.join(root, 'dist', 'rust', binaryName(platform));
  const fingerprint = path.join(root, 'dist', 'rust', FINGERPRINT_NAME);
  mkdirSync(path.dirname(destination), { recursive: true });

  const suffix = `.fetch-${process.pid}-${Date.now()}`;
  const tempBinary = `${destination}${suffix}`;
  const tempFingerprint = `${fingerprint}${suffix}`;
  try {
    writeFileSync(tempBinary, bytes, { mode: 0o755 });
    chmodSync(tempBinary, 0o755);
    writeFileSync(tempFingerprint, `${JSON.stringify(metadata, null, 2)}\n`);
    // Staged fingerprint first: a reader that sees the new binary always has its
    // matching metadata. A crash between the renames fails `--check` loudly
    // rather than presenting a binary as current without its hash.
    replaceFile(tempFingerprint, fingerprint);
    replaceFile(tempBinary, destination);
    return { binary: destination, fingerprint, digest };
  } finally {
    rmSync(tempBinary, { force: true });
    rmSync(tempFingerprint, { force: true });
  }
}

/** `file://` URLs and plain paths are read locally; everything else is fetched. */
export function createLocalOrHttpDownloader({ token = process.env.GITHUB_TOKEN, fetchImpl = fetch } = {}) {
  return async (url) => {
    if (url.startsWith('file://')) return readFileSync(fileURLToPath(url));
    if (!url.startsWith('http://') && !url.startsWith('https://')) return readFileSync(url);
    const response = await fetchImpl(url, {
      headers: {
        Accept: 'application/octet-stream',
        'User-Agent': 'codeman-fetch-rust-core',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!response.ok) throw new Error(`GET ${url} returned HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
}

/**
 * Resolve the binary and fingerprint asset URLs from a GitHub release. The
 * fingerprint asset is the binary asset name plus `.fingerprint.json`.
 */
export async function resolveReleaseAssets({
  repo = DEFAULT_REPO,
  tag,
  assetName,
  token = process.env.GITHUB_TOKEN,
  fetchImpl = fetch,
}) {
  if (!tag) throw new Error('a release tag is required');
  if (!assetName) throw new Error('a platform asset name is required');
  const api = `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const response = await fetchImpl(api, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'codeman-fetch-rust-core',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!response.ok) throw new Error(`release ${tag} not found: HTTP ${response.status} (${api})`);
  const release = await response.json();
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const binary = byName.get(assetName);
  const fingerprint = byName.get(`${assetName}.fingerprint.json`);
  if (!binary) {
    throw new Error(
      `release ${tag} has no ${assetName} asset` +
        (assets.length ? ` (has: ${assets.map((asset) => asset.name).join(', ')})` : '')
    );
  }
  if (!fingerprint) {
    throw new Error(`release ${tag} has no ${assetName}.fingerprint.json asset`);
  }
  return { binaryUrl: binary.browser_download_url, fingerprintUrl: fingerprint.browser_download_url };
}

/**
 * Download, verify and stage one platform's sidecar. `download` is injected so
 * tests never touch the network; `binaryUrl`/`fingerprintUrl` may be omitted
 * only when a release resolver is supplied.
 */
export async function fetchRustCore({
  root = ROOT,
  platform = process.platform,
  arch = process.arch,
  binaryUrl,
  fingerprintUrl,
  download,
  assets,
  log = console.log,
}) {
  const assetName = platformAssetName(platform, arch);
  if (!assetName) throw new Error(`no Rust sidecar release asset for ${platform}/${arch}`);
  if (!download) throw new Error('a download function is required');
  const urls = binaryUrl ? { binaryUrl, fingerprintUrl: fingerprintUrl ?? `${binaryUrl}.fingerprint.json` } : assets;
  if (!urls?.binaryUrl || !urls?.fingerprintUrl) {
    throw new Error('binaryUrl/fingerprintUrl or resolved assets are required');
  }

  const [binaryBytes, fingerprintBytes] = await Promise.all([download(urls.binaryUrl), download(urls.fingerprintUrl)]);
  let metadata;
  try {
    metadata = JSON.parse(fingerprintBytes.toString('utf8'));
  } catch {
    throw new Error(`fingerprint ${urls.fingerprintUrl} is not valid JSON`);
  }
  const staged = stageVerifiedBinary({ root, platform, bytes: binaryBytes, metadata });
  log(`[rust] fetched ${assetName} (${binaryBytes.length} bytes) -> ${path.relative(root, staged.binary)}`);
  return { assetName, ...staged, metadata };
}

function option(args, name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
}

function printHelp() {
  console.log('Usage: node scripts/fetch-rust-core.mjs [options]');
  console.log('  --tag <tag>               release tag (default: codeman@<package version>)');
  console.log(`  --repo <owner/name>       GitHub repository (default: ${DEFAULT_REPO})`);
  console.log('  --url <binary-url>        fetch this binary directly instead of a release asset');
  console.log('  --fingerprint-url <url>   companion fingerprint (default: <binary-url>.fingerprint.json)');
  console.log('  --platform <node-platform>  target platform (default: this host)');
  console.log('  --arch <node-arch>        target architecture (default: this host)');
}

export function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return 0;
  }
  return null;
}

async function run(argv) {
  const tag = option(argv, '--tag', releaseTag(packageVersion()));
  const repo = option(argv, '--repo', process.env.CODEMAN_RELEASE_REPO ?? DEFAULT_REPO);
  const platform = option(argv, '--platform', process.platform);
  const arch = option(argv, '--arch', process.arch);
  const binaryUrl = option(argv, '--url', '');
  const fingerprintUrl = option(argv, '--fingerprint-url', '');
  const download = createLocalOrHttpDownloader();
  const assetName = platformAssetName(platform, arch);
  if (!assetName) throw new Error(`no Rust sidecar release asset for ${platform}/${arch}`);
  const assets = binaryUrl
    ? { binaryUrl, fingerprintUrl: fingerprintUrl || `${binaryUrl}.fingerprint.json` }
    : await resolveReleaseAssets({ repo, tag, assetName });
  await fetchRustCore({ platform, arch, download, assets });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const argv = process.argv.slice(2);
  if (main(argv) !== 0) {
    run(argv).catch((error) => {
      console.error(`[rust] fetch failed: ${error instanceof Error ? error.message : error}`);
      console.error('[rust] the JavaScript path is unaffected; no binary was staged.');
      process.exitCode = 1;
    });
  }
}

export { ROOT };
