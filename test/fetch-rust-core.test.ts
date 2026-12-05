/**
 * scripts/fetch-rust-core.mjs without the network: fingerprint validation,
 * atomic staging (mode 0755), the injected downloader path, local `file://`
 * URLs, and release asset naming.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  binaryName,
  createLocalOrHttpDownloader,
  fetchRustCore,
  main,
  platformAssetName,
  releaseTag,
  resolveReleaseAssets,
  sha256,
  stageVerifiedBinary,
  validateFingerprint,
} from '../scripts/fetch-rust-core.mjs';

let tempDir: string;

function metadataFor(bytes: Buffer, binary = binaryName('linux')) {
  return {
    binary,
    builtAt: '2026-12-05T00:00:00.000Z',
    sourceHash: 'a'.repeat(64),
    binarySha256: sha256(bytes),
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'codeman-fetch-rust-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('release asset naming', () => {
  it('maps Node platforms and architectures to the published asset names', () => {
    expect(platformAssetName('linux', 'x64')).toBe('codeman-core-linux-x64');
    expect(platformAssetName('linux', 'arm64')).toBe('codeman-core-linux-arm64');
    expect(platformAssetName('darwin', 'arm64')).toBe('codeman-core-macos-arm64');
    expect(platformAssetName('win32', 'x64')).toBe('codeman-core-win-x64');
    expect(platformAssetName('freebsd', 'x64')).toBeNull();
    expect(platformAssetName('linux', 'ia32')).toBeNull();
    // Listed as "build locally" rather than promised by a release asset.
    expect(platformAssetName('darwin', 'x64')).toBeNull();
    expect(platformAssetName('win32', 'arm64')).toBeNull();
    expect(releaseTag('1.52.1')).toBe('codeman@1.52.1');
  });

  it('matches the platform matrix in the release workflow', () => {
    const workflow = readFileSync(join(process.cwd(), '.github/workflows/release.yml'), 'utf8');
    const platforms = [...workflow.matchAll(/^\s+- platform: (\S+)$/gm)].map((match) => match[1]);
    expect(platforms.sort()).toEqual(['linux-arm64', 'linux-x64', 'macos-arm64', 'win-x64']);
  });
});

describe('fingerprint validation and staging', () => {
  it('writes the binary with mode 0755 and its fingerprint atomically', () => {
    const bytes = Buffer.from('fake sidecar bytes\n');
    const metadata = metadataFor(bytes);
    const staged = stageVerifiedBinary({ root: tempDir, platform: 'linux', bytes, metadata });

    expect(staged.digest).toBe(sha256(bytes));
    expect(staged.binary).toBe(join(tempDir, 'dist', 'rust', 'codeman-core'));
    expect(readFileSync(staged.binary)).toEqual(bytes);
    expect(JSON.parse(readFileSync(staged.fingerprint, 'utf8'))).toEqual(metadata);
    if (process.platform !== 'win32') expect(statSync(staged.binary).mode & 0o777).toBe(0o755);
  });

  it('replaces an existing binary and leaves no temp files behind', () => {
    const destination = join(tempDir, 'dist', 'rust', 'codeman-core');
    mkdirSync(join(tempDir, 'dist', 'rust'), { recursive: true });
    writeFileSync(destination, 'old');

    const bytes = Buffer.from('new');
    stageVerifiedBinary({ root: tempDir, platform: 'linux', bytes, metadata: metadataFor(bytes) });

    expect(readFileSync(destination)).toEqual(bytes);
    const entries = readdirSync(join(tempDir, 'dist', 'rust'));
    expect(entries.sort()).toEqual(['codeman-core', 'codeman-core.fingerprint.json']);
  });

  it('refuses bytes that do not match the fingerprint and writes nothing', () => {
    const bytes = Buffer.from('actual');
    const metadata = metadataFor(Buffer.from('other'));
    expect(() => stageVerifiedBinary({ root: tempDir, platform: 'linux', bytes, metadata })).toThrow(
      /does not match fingerprint/
    );
    expect(existsSync(join(tempDir, 'dist', 'rust', 'codeman-core'))).toBe(false);
  });

  it('rejects a malformed or foreign fingerprint', () => {
    const bytes = Buffer.from('x');
    expect(() => validateFingerprint(null, 'linux')).toThrow(/not a JSON object/);
    expect(() => validateFingerprint({ ...metadataFor(bytes), binary: '' }, 'linux')).toThrow(/no binary name/);
    expect(() => validateFingerprint({ ...metadataFor(bytes), binary: 'codeman-core.exe' }, 'linux')).toThrow(
      /expected codeman-core/
    );
    expect(() => validateFingerprint({ ...metadataFor(bytes), sourceHash: 'nope' }, 'linux')).toThrow(/sourceHash/);
    expect(() => validateFingerprint({ ...metadataFor(bytes), binarySha256: 'nope' }, 'linux')).toThrow(/binarySha256/);
  });

  it('stages the platform-specific file name', () => {
    const bytes = Buffer.from('win');
    const metadata = metadataFor(bytes, 'codeman-core.exe');
    const staged = stageVerifiedBinary({ root: tempDir, platform: 'win32', bytes, metadata });
    expect(staged.binary).toBe(join(tempDir, 'dist', 'rust', 'codeman-core.exe'));
  });
});

describe('fetchRustCore', () => {
  it('downloads and stages the matching asset through an injected downloader', async () => {
    const bytes = Buffer.from('downloaded sidecar\n');
    const metadata = metadataFor(bytes);
    const calls: string[] = [];
    const download = async (url: string) => {
      calls.push(url);
      return url.endsWith('.fingerprint.json') ? Buffer.from(JSON.stringify(metadata)) : bytes;
    };

    const result = await fetchRustCore({
      root: tempDir,
      platform: 'linux',
      arch: 'x64',
      binaryUrl: 'https://example.invalid/codeman-core-linux-x64',
      download,
      log: () => {},
    });

    expect(result.assetName).toBe('codeman-core-linux-x64');
    expect(calls).toEqual([
      'https://example.invalid/codeman-core-linux-x64',
      'https://example.invalid/codeman-core-linux-x64.fingerprint.json',
    ]);
    expect(readFileSync(join(tempDir, 'dist', 'rust', 'codeman-core'))).toEqual(bytes);
  });

  it('works from local file:// URLs without a network', async () => {
    const bytes = Buffer.from('local sidecar\n');
    const metadata = metadataFor(bytes);
    const binaryFile = join(tempDir, 'asset');
    const fingerprintFile = join(tempDir, 'asset.fingerprint.json');
    writeFileSync(binaryFile, bytes);
    writeFileSync(fingerprintFile, JSON.stringify(metadata));

    const result = await fetchRustCore({
      root: join(tempDir, 'install'),
      platform: 'linux',
      arch: 'x64',
      binaryUrl: pathToFileURL(binaryFile).href,
      fingerprintUrl: pathToFileURL(fingerprintFile).href,
      download: createLocalOrHttpDownloader(),
      log: () => {},
    });

    expect(result.digest).toBe(sha256(bytes));
    expect(readFileSync(join(tempDir, 'install', 'dist', 'rust', 'codeman-core'))).toEqual(bytes);
  });

  it('rejects unsupported platforms before any download', async () => {
    let calls = 0;
    await expect(
      fetchRustCore({
        root: tempDir,
        platform: 'linux',
        arch: 'ia32',
        binaryUrl: 'https://example.invalid/x',
        download: async () => {
          calls++;
          return Buffer.alloc(0);
        },
      })
    ).rejects.toThrow(/no Rust sidecar release asset/);
    expect(calls).toBe(0);
  });
});

describe('resolveReleaseAssets', () => {
  const assets = [
    { name: 'codeman-core-linux-x64', browser_download_url: 'https://example.invalid/bin' },
    {
      name: 'codeman-core-linux-x64.fingerprint.json',
      browser_download_url: 'https://example.invalid/fp',
    },
  ];

  it('finds the binary and its fingerprint in the release payload', async () => {
    const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ assets }) });
    await expect(
      resolveReleaseAssets({
        tag: 'codeman@1.0.0',
        assetName: 'codeman-core-linux-x64',
        fetchImpl: fakeFetch,
        token: '',
      })
    ).resolves.toEqual({
      binaryUrl: 'https://example.invalid/bin',
      fingerprintUrl: 'https://example.invalid/fp',
    });
  });

  it('explains a release with no matching asset', async () => {
    const fakeFetch = async () => ({ ok: true, status: 200, json: async () => ({ assets: [] }) });
    await expect(
      resolveReleaseAssets({
        tag: 'codeman@1.0.0',
        assetName: 'codeman-core-linux-arm64',
        fetchImpl: fakeFetch,
        token: '',
      })
    ).rejects.toThrow(/has no codeman-core-linux-arm64 asset/);
  });

  it('reports a missing release', async () => {
    const fakeFetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
    await expect(
      resolveReleaseAssets({
        tag: 'codeman@0.0.0',
        assetName: 'codeman-core-linux-x64',
        fetchImpl: fakeFetch,
        token: '',
      })
    ).rejects.toThrow(/HTTP 404/);
  });
});

describe('CLI', () => {
  it('prints help and does not download', () => {
    expect(main(['--help'])).toBe(0);
    expect(main([])).toBeNull();
  });
});
