#!/usr/bin/env node
/**
 * @fileoverview Codeman hotspot harness (wave 4).
 *
 * Drives a real WebServer on an ephemeral port (never the live 3000 server) and
 * measures the p50/p95 latency of the operations agents and the dashboard hit:
 *
 *   status            GET /api/status (cold light-state cache, i.e. a poll slower than 1s)
 *   last-response     GET /api/sessions/:id/last-response?context=full
 *   files-search      GET /api/sessions/:id/files?q=... (JS walk; Rust disabled)
 *   inbox-read        GET /api/sessions/:id/inbox
 *   sse-fanout        one 64 KiB terminal chunk fanned out to N SSE clients
 *   terminal-burst    six sessions bursting terminal chunks to N SSE clients
 *
 * Everything runs against an isolated HOME/data dir and a temp workspace, so it
 * never reads or writes the operator's real state.
 *
 * Usage:
 *   npm run build                                    # the harness imports dist/
 *   node scripts/bench/hotspots.mjs [--runs N] [--case NAME] [--json]
 *   node --cpu-prof --cpu-prof-dir=/tmp/codeman-prof scripts/bench/hotspots.mjs --case terminal-burst
 *
 * No dependencies outside Node's standard library.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { Session as InspectorSession } from 'node:inspector';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIST_SERVER = join(ROOT, 'dist', 'web', 'server.js');

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
}
const hasFlag = (name) => args.includes(name);
const RUNS = Number.parseInt(option('--runs', '25'), 10);
const ONLY = option('--case', '');
const JSON_OUT = hasFlag('--json');
const JSON_FILE = option('--out', '');
const PROFILE_CASE = option('--profile', '');
const PROFILE_OUT = option('--profile-out', join('/tmp', 'codeman-hotspots.cpuprofile'));
const CLIENTS = Number.parseInt(option('--clients', '8'), 10);
// Optional real corpus for files-search. The default is a hermetic temp tree;
// pointing this at a checkout measures the same walk on real directories.
const FILES_ROOT = option('--files-root', '');
const FILES_QUERY = option('--files-query', 'needle');

if (!Number.isFinite(RUNS) || RUNS < 3) throw new Error('--runs must be >= 3');

// Isolate every path the server can touch BEFORE importing it. The state store
// and transcript helpers snapshot some of these at module load.
const BENCH_ROOT = mkdtempSync(join(tmpdir(), 'codeman-hotspots-'));
const HOME = join(BENCH_ROOT, 'home');
const WORKSPACE = join(BENCH_ROOT, 'workspace');
const SEARCH_ROOT = FILES_ROOT ? resolve(FILES_ROOT) : WORKSPACE;
const CLAUDE_DIR = join(HOME, '.claude');
process.env.HOME = HOME;
process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR;
process.env.CODEMAN_DATA_DIR = join(BENCH_ROOT, 'data');
process.env.CODEMAN_CASES_PATH = join(BENCH_ROOT, 'cases');
// Default mirrors a deployed install: a staged dist/rust binary auto-enables.
// `--rust=off` forces the JS fallback so the two paths can be compared.
if (option('--rust', 'auto') === 'off') process.env.CODEMAN_RUST_CORE = '0';
process.env.CODEMAN_MULTIUSER = '0';
process.env.CLAUDE_CONFIG_DIR = CLAUDE_DIR;

mkdirSync(join(CLAUDE_DIR, 'projects', 'bench-project'), { recursive: true });

function makeWorkspace() {
  // 120 folders x 20 files = 2,400 entries, three match names. Enough for the
  // search walk to do real readdir/stat work without taking minutes to create.
  if (!FILES_ROOT) {
    for (let folder = 0; folder < 120; folder++) {
      const dir = join(WORKSPACE, `module-${folder}`, folder % 4 === 0 ? 'nested' : 'src');
      mkdirSync(dir, { recursive: true });
      for (let file = 0; file < 20; file++) {
        const name = file === 7 && folder % 20 === 0 ? `needle-${folder}-${file}.ts` : `file-${file}.ts`;
        writeFileSync(join(dir, name), `export const value${file} = ${folder};\n`);
      }
    }
  }
  // Make the transcript session's workingDir exist.
  mkdirSync(join(WORKSPACE, 'transcript-session'), { recursive: true });
}

function makeTranscript(sessionId, bytes) {
  const line = (index) => {
    const text =
      `Assistant answer ${index}: ` + 'The quick brown fox jumps over the lazy dog. '.repeat(40) + `end-${index}`;
    return JSON.stringify({
      type: 'assistant',
      timestamp: new Date(1700000000000 + index * 1000).toISOString(),
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [{ type: 'text', text }],
        usage: { input_tokens: 12, output_tokens: 34 },
      },
    });
  };
  const path = join(CLAUDE_DIR, 'projects', 'bench-project', `${sessionId}.jsonl`);
  let written = 0;
  let index = 0;
  const fd = [];
  while (written < bytes) {
    const row = line(index++) + '\n';
    fd.push(row);
    written += Buffer.byteLength(row);
  }
  writeFileSync(path, fd.join(''));
  return { path, lines: index };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  return {
    n: samples.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    mean,
    min: sorted[0],
    max: sorted[sorted.length - 1],
  };
}

function fmt(value) {
  return value >= 10 ? value.toFixed(2) : value >= 1 ? value.toFixed(3) : value.toFixed(4);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  makeWorkspace();
  if (!readFileSync(DIST_SERVER)) throw new Error(`${DIST_SERVER} missing; run npm run build first`);

  const { WebServer } = await import(DIST_SERVER);
  const { Session } = await import(join(ROOT, 'dist', 'session.js'));
  const { agentInbox } = await import(join(ROOT, 'dist', 'web', 'agent-inbox.js'));
  const { ClaudeTranscriptReader } = await import(join(ROOT, 'dist', 'web', 'claude-response-transcript.js'));

  const transcriptSessionId = '11111111-2222-4333-8444-555555555555';
  const transcript = makeTranscript(
    transcriptSessionId,
    Number.parseInt(option('--transcript-mb', '4'), 10) * 1024 * 1024
  );

  const server = new WebServer(0, false, true);
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.boundPort}`;

  // Ten real Sessions: the shape /api/status serializes is production's own.
  const sessions = [];
  for (let index = 0; index < 10; index++) {
    const id = index === 0 ? transcriptSessionId : `bench-session-${String(index).padStart(2, '0')}`;
    const session = new Session({
      id,
      workingDir: index === 0 ? join(WORKSPACE, 'transcript-session') : index === 1 ? SEARCH_ROOT : WORKSPACE,
      mode: 'claude',
      name: `bench-${index}`,
      envOverrides: index === 0 ? { CLAUDE_CONFIG_DIR: CLAUDE_DIR } : undefined,
    });
    sessions.push(session);
    server.sessions.set(id, session);
  }

  // The transcript reader caches per path; warm it once before measuring so the
  // table reflects the steady poll (new lines appended) rather than first boot.
  const warmReader = new ClaudeTranscriptReader();
  await warmReader.read(transcript.path);

  // A separate reader per request would parse 4 MiB every time; production uses
  // one reader. `last-response` therefore measures the steady-state read, and
  // `--cold-transcript` removes the warmup to show first-load cost separately.
  const coldTranscript = hasFlag('--cold-transcript');

  async function get(path) {
    const started = performance.now();
    const response = await fetch(baseUrl + path);
    const body = await response.arrayBuffer();
    const elapsed = performance.now() - started;
    if (!response.ok)
      throw new Error(`${path} -> HTTP ${response.status}: ${Buffer.from(body).toString().slice(0, 200)}`);
    return { elapsed, bytes: body.byteLength };
  }

  const results = {};
  const cases = [];

  // In-process V8 profile: started just before the selected case and stopped
  // after it, so module loading and fixture setup do not drown the samples.
  const inspector = new InspectorSession();
  const inspectorPost = (method, params = {}) =>
    new Promise((resolve, reject) => {
      inspector.post(method, params, (error, result) => (error ? reject(error) : resolve(result)));
    });
  let profiling = false;

  async function measure(name, fn) {
    if (ONLY && ONLY !== name) return;
    const samples = [];
    const bytes = [];
    if (name === PROFILE_CASE) {
      inspector.connect();
      await inspectorPost('Profiler.enable');
      await inspectorPost('Profiler.setSamplingInterval', { interval: 100 });
      await inspectorPost('Profiler.start');
      profiling = true;
    }
    try {
      // Warmup is excluded from the samples but lets JIT/V8 settle.
      for (let index = 0; index < Math.min(3, RUNS); index++) await fn(index);
      for (let index = 0; index < RUNS; index++) {
        const sample = await fn(index);
        samples.push(sample.elapsed);
        bytes.push(sample.bytes ?? 0);
      }
    } finally {
      if (profiling) {
        const { profile } = await inspectorPost('Profiler.stop');
        mkdirSync(dirname(PROFILE_OUT), { recursive: true });
        writeFileSync(PROFILE_OUT, JSON.stringify(profile));
        console.log(`profile ${PROFILE_OUT} (${(profile.samples ?? []).length} samples)`);
        inspector.disconnect();
        profiling = false;
      }
    }
    results[name] = { ...summarize(samples), bytes: bytes.reduce((a, b) => a + b, 0) / bytes.length };
    cases.push(name);
    if (!JSON_OUT) {
      const r = results[name];
      console.log(
        `${name.padEnd(18)} p50 ${fmt(r.p50).padStart(9)} ms  p95 ${fmt(r.p95).padStart(9)} ms  ` +
          `mean ${fmt(r.mean).padStart(9)} ms  body ${(r.bytes / 1024).toFixed(1)} KiB  n=${r.n}`
      );
    }
  }

  // ── status ────────────────────────────────────────────────────────────────
  await measure('status', async () => {
    // Dashboards poll slower than LIGHT_STATE_CACHE_TTL_MS (1s), so the useful
    // number is the cold compute + serialize path, not the 1s cache hit.
    server.cachedLightState = null;
    server.cachedSessionsList = null;
    return get('/api/status');
  });

  // ── last-response ─────────────────────────────────────────────────────────
  await measure('last-response', async () => {
    if (!coldTranscript) {
      // Production's reader is reused across polls. Append one line first so
      // the read is incremental, exactly like a turn that just finished.
      appendFileSync(
        transcript.path,
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date().toISOString(),
          message: { role: 'assistant', content: [{ type: 'text', text: 'bench incremental answer' }] },
        }) + '\n'
      );
    }
    return get(`/api/sessions/${transcriptSessionId}/last-response?context=full`);
  });

  // ── files-search ──────────────────────────────────────────────────────────
  await measure('files-search', async () =>
    get(`/api/sessions/bench-session-01/files?q=${encodeURIComponent(FILES_QUERY)}&depth=10&showHidden=false`)
  );

  // ── inbox-read ────────────────────────────────────────────────────────────
  const inboxSession = 'bench-session-02';
  for (let index = 0; index < 20; index++) {
    agentInbox.post(inboxSession, 'bench-sender', `message ${index} ${'x'.repeat(200)}`);
  }
  await measure('inbox-read', async () => get(`/api/sessions/${inboxSession}/inbox`));

  // ── SSE clients ───────────────────────────────────────────────────────────
  async function openSseClient() {
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/api/events`, {
      headers: { accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`SSE -> HTTP ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const seen = new Set();
    const waiters = new Set();
    let bytes = 0;
    let hasInit = false;
    const MARKER = /BENCH(?:FANOUT|BURST)[A-Za-z0-9_-]+#/g;
    const pump = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          const text = decoder.decode(value, { stream: true });
          if (!hasInit && text.includes('event: init')) hasInit = true;
          for (const match of text.matchAll(MARKER)) seen.add(match[0]);
          for (const waiter of [...waiters]) {
            if (seen.has(waiter.marker)) {
              waiters.delete(waiter);
              clearTimeout(waiter.timer);
              waiter.resolve();
            }
          }
        }
      } catch {
        /* aborted at teardown */
      }
    })();

    const waitFor = (marker, timeoutMs = 10_000) => {
      if (seen.has(marker)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const waiter = { marker, resolve, timer: null };
        waiter.timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(
            new Error(
              `SSE marker ${marker} timed out (received ${seen.size} markers, ${(bytes / 1024).toFixed(0)} KiB)`
            )
          );
        }, timeoutMs);
        waiters.add(waiter);
      });
    };
    const waitForInit = async () => {
      const started = performance.now();
      while (!hasInit) {
        if (performance.now() - started > 10_000) throw new Error('SSE init timed out');
        await sleep(5);
      }
    };
    return { waitFor, waitForInit, close: () => controller.abort(), pump };
  }

  const clients = [];
  for (let index = 0; index < CLIENTS; index++) clients.push(await openSseClient());
  await Promise.all(clients.map((client) => client.waitForInit));
  // Let the init events drain so they are not counted in the first fan-out.
  await sleep(100);

  // ── sse-fanout ────────────────────────────────────────────────────────────
  const fanoutSession = 'bench-session-03';
  const chunk64k = 'x'.repeat(64 * 1024);
  let markerSeq = 0;
  await measure('sse-fanout', async () => {
    const marker = `BENCHFANOUT${markerSeq++}_#`;
    const started = performance.now();
    // > BATCH_FLUSH_THRESHOLD flushes synchronously to every client.
    server.batchTerminalData(fanoutSession, chunk64k + marker);
    await Promise.all(clients.map((client) => client.waitFor(marker)));
    return { elapsed: performance.now() - started, bytes: chunk64k.length * CLIENTS };
  });

  // ── terminal-burst ────────────────────────────────────────────────────────
  const burstSessions = [
    'bench-session-04',
    'bench-session-05',
    'bench-session-06',
    'bench-session-07',
    'bench-session-08',
    'bench-session-09',
  ];
  const burstRounds = Number.parseInt(option('--burst-rounds', '30'), 10);
  const burstChunk = 1024;
  // Two dashboard tabs, not the 8-client fan-out stress: a burst that overflows
  // a deliberately backpressured client drops terminal chunks by design
  // (`session:needsRefresh` recovers them), which is not a latency sample.
  const burstClients = clients.slice(0, Math.min(2, clients.length));
  await measure('terminal-burst', async () => {
    const expected = [];
    const started = performance.now();
    for (let round = 0; round < burstRounds; round++) {
      for (const sessionId of burstSessions) {
        const marker = `BENCHBURST${markerSeq++}_${sessionId}_${round}_#`;
        expected.push(marker);
        // Payload stays under the 32 KiB flush threshold, so this exercises the
        // real 16-50ms batching timers instead of the immediate-flush shortcut.
        server.batchTerminalData(sessionId, `${marker}${'y'.repeat(burstChunk)}`);
      }
      if (round % 6 === 5) await sleep(8);
    }
    await Promise.all(burstClients.map((client) => Promise.all(expected.map((marker) => client.waitFor(marker)))));
    return { elapsed: performance.now() - started, bytes: expected.length * burstClients.length * burstChunk };
  });

  // ── teardown ──────────────────────────────────────────────────────────────
  for (const client of clients) client.close();
  await server.stop().catch(() => {});

  const payload = {
    env: { node: process.version, platform: process.platform, arch: process.arch, runs: RUNS, clients: CLIENTS },
    transcript: { lines: transcript.lines, bytes: readFileSync(transcript.path).length },
    workspace: { root: SEARCH_ROOT, synthetic: !FILES_ROOT, query: FILES_QUERY },
    results,
  };
  if (JSON_FILE) writeFileSync(JSON_FILE, JSON.stringify(payload, null, 2));
  if (JSON_OUT) console.log(JSON.stringify(payload, null, 2));
  else console.log(`\nworkspace ${WORKSPACE}`);

  rmSync(BENCH_ROOT, { recursive: true, force: true });

  // A non-empty failure marker makes a profiling wrapper easy to read.
  if (!JSON_OUT) console.error('hotspots: done');
  // SSE keepalive timers and undici's keep-alive sockets can hold the loop open
  // after every server resource is stopped; this is a one-shot measurement.
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
