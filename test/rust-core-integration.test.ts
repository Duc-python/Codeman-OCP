/**
 * Rust sidecar integration + fallback.
 *
 * The real binary is exercised when `target/release/codeman-core` exists (it is
 * skipped on CI machines without a Rust build). Fallback tests use a tiny fake
 * sidecar so every failure mode is covered without cargo.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SubagentWatcher } from '../src/subagent-watcher.js';
import { resetRustCoreResolution, resolveRustCoreBinary, scanTranscriptWithRust } from '../src/utils/rust-core.js';

const previousEnabled = process.env.CODEMAN_RUST_CORE;
const previousBinary = process.env.CODEMAN_RUST_CORE_BIN;
const realBinary = join(process.cwd(), 'target', 'release', 'codeman-core');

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

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'codeman-rust-integration-'));
  process.env.CODEMAN_RUST_CORE = '1';
  delete process.env.CODEMAN_RUST_CORE_BIN;
  resetRustCoreResolution();
});

afterEach(() => {
  restoreEnv();
  rmSync(tempDir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('rust sidecar bridge', () => {
  it('honours an explicit binary override and does not fall back when it is missing', () => {
    const binary = fakeSidecar('sidecar.mjs', 'process.exit(0);');
    process.env.CODEMAN_RUST_CORE_BIN = binary;
    resetRustCoreResolution();
    expect(resolveRustCoreBinary()).toBe(binary);

    process.env.CODEMAN_RUST_CORE_BIN = join(tempDir, 'absent');
    resetRustCoreResolution();
    expect(resolveRustCoreBinary()).toBeNull();
  });

  it('returns entries from a successful sidecar job', async () => {
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar(
      'ok.mjs',
      `let input = '';
       process.stdin.on('data', (chunk) => { input += chunk; });
       process.stdin.on('end', () => {
         const request = JSON.parse(input);
         process.stdout.write(JSON.stringify({
           ok: true,
           entries: [{ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', requestedLimit: request.limit ?? null }]
         }));
       });`
    );
    const entries = await scanTranscriptWithRust<{ requestedLimit: number | null }>('/tmp/does-not-matter', 2);
    expect(entries).toEqual([{ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', requestedLimit: 2 }]);
  });

  it('returns null when the flag is explicitly off', async () => {
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar('ok.mjs', 'process.exit(0);');
    process.env.CODEMAN_RUST_CORE = '0';
    expect(await scanTranscriptWithRust('/tmp/does-not-matter')).toBeNull();
  });

  it('returns null on a non-zero exit', async () => {
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar('fail.mjs', 'process.exit(3);');
    expect(await scanTranscriptWithRust('/tmp/does-not-matter')).toBeNull();
  });

  it('returns null on malformed stdout', async () => {
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar('garbage.mjs', "process.stdout.write('not json');");
    expect(await scanTranscriptWithRust('/tmp/does-not-matter')).toBeNull();
  });

  it('returns null on ok:false', async () => {
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar(
      'not-ok.mjs',
      "process.stdout.write(JSON.stringify({ ok: false, error: 'nope' }));"
    );
    expect(await scanTranscriptWithRust('/tmp/does-not-matter')).toBeNull();
  });

  it('returns null on a spawn failure (non-executable file)', async () => {
    const binary = join(tempDir, 'not-executable');
    writeFileSync(binary, 'not a program');
    chmodSync(binary, 0o644);
    process.env.CODEMAN_RUST_CORE_BIN = binary;
    resetRustCoreResolution();
    expect(await scanTranscriptWithRust('/tmp/does-not-matter')).toBeNull();
  });

  it('returns null after a timeout', async () => {
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar('slow.mjs', 'setTimeout(() => {}, 5000);');
    expect(await scanTranscriptWithRust('/tmp/does-not-matter', undefined, { timeoutMs: 100 })).toBeNull();
  });
});

describe.skipIf(process.platform === 'win32')('SubagentWatcher.getTranscript integration', () => {
  function watcherFor(filePath: string): SubagentWatcher {
    const watcher = new SubagentWatcher();
    const internals = watcher as unknown as { agentInfo: Map<string, { filePath: string }> };
    internals.agentInfo.set('agent-1', { filePath });
    return watcher;
  }

  it('uses the sidecar result when it succeeds', async () => {
    const transcript = join(tempDir, 'agent-1.jsonl');
    writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":"from file"}}\n');
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar(
      'ok.mjs',
      `process.stdin.resume();
       process.stdin.on('end', () => {
         process.stdout.write(JSON.stringify({ ok: true, entries: [{ type: 'assistant', rust: true }] }));
       });`
    );

    const entries = await watcherFor(transcript).getTranscript('agent-1');
    expect(entries).toEqual([{ type: 'assistant', rust: true }]);
  });

  it('passes the last-N limit to the sidecar', async () => {
    const transcript = join(tempDir, 'agent-1.jsonl');
    writeFileSync(transcript, '{"type":"user"}\n');
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar(
      'limit.mjs',
      `let input = '';
       process.stdin.on('data', (chunk) => { input += chunk; });
       process.stdin.on('end', () => {
         const request = JSON.parse(input);
         process.stdout.write(JSON.stringify({ ok: true, entries: [{ limit: request.limit ?? null }] }));
       });`
    );

    const entries = await watcherFor(transcript).getTranscript('agent-1', 3);
    expect(entries).toEqual([{ limit: 3 }]);
  });

  it('falls back to the JS readFile path when the sidecar fails', async () => {
    const transcript = join(tempDir, 'agent-1.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'one' } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'two' } }),
      ].join('\n')
    );
    process.env.CODEMAN_RUST_CORE_BIN = fakeSidecar('garbage.mjs', "process.stdout.write('not json');");

    const entries = await watcherFor(transcript).getTranscript('agent-1');
    expect(entries.map((entry) => entry.type)).toEqual(['user', 'assistant']);
  });
});

describe.skipIf(process.platform === 'win32' || !existsSync(realBinary))('real codeman-core binary', () => {
  it('matches the JS parse on real JSONL, including the last-N limit', async () => {
    process.env.CODEMAN_RUST_CORE_BIN = realBinary;
    resetRustCoreResolution();
    const transcript = join(tempDir, 'agent-real.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'one' } }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-01-01T00:00:01Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read' }] },
      }),
      'not json',
      JSON.stringify({ type: 'result', timestamp: '2026-01-01T00:00:02Z' }),
    ];
    writeFileSync(transcript, `${lines.join('\n')}\n`);

    const all = await scanTranscriptWithRust(transcript);
    expect(all?.map((entry) => (entry as { type?: string }).type)).toEqual(['user', 'assistant', 'result']);

    const last = await scanTranscriptWithRust(transcript, 1);
    expect(last).toEqual([{ type: 'result', timestamp: '2026-01-01T00:00:02Z' }]);
  });
});
