#!/usr/bin/env node
/**
 * Terminal pane-capture benchmark: capture cost and event-loop delay, before vs
 * after the async capture work (`TmuxManager.capturePaneTextAsync`).
 *
 * Runs against a PRIVATE tmux socket created for this process, so it never sees
 * or kills anybody's live Codeman sessions. The socket and the temporary data
 * directory are removed on exit.
 *
 *   node --import tsx scripts/bench/terminal-capture.mjs --mode sync
 *   node --import tsx scripts/bench/terminal-capture.mjs --mode async
 *   node --import tsx scripts/bench/terminal-capture.mjs --mode both
 *
 * `sync` measures `capturePaneText()` (the pre-change timer/web path: the whole
 * event loop waits for tmux). `async` measures `capturePaneTextAsync()` (the
 * post-change path). `both` runs the two in separate manager instances over the
 * same panes so the numbers are comparable.
 *
 * Metrics:
 * - capture p50/p95: wall time from asking tmux to having the text. In sync mode
 *   that is also how long the Node event loop was blocked.
 * - call p50/p95: wall time the CALL occupies the event loop. Sync: the whole
 *   capture. Async: the microtask that starts the child process.
 * - event-loop delay p50/p95/p99/max under a 10 ms catch-up ticker that asks for
 *   one pane capture per tick (a screenful of sessions on their timers).
 * - CPU time for the load window, as percent of one core.
 *
 * Exit codes: 0 ok, 1 tmux unavailable or async requested on a tree without it.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

const SESSIONS = 6;
const CAPTURE_ITERATIONS = 300;
const LOAD_MS = 4000;
const TICK_MS = 10;
/** Production probe cadence: one capture per session per PANE_PROBE_MIN_INTERVAL_MS. */
const PROBE_INTERVAL_MS = 1500;
const PROBE_PHASE_MS = 6000;

const argv = process.argv.slice(2);
const modeArg = (() => {
  const i = argv.indexOf('--mode');
  return i >= 0 ? argv[i + 1] : 'both';
})();
if (!['sync', 'async', 'both'].includes(modeArg)) {
  console.error(`Unknown --mode ${JSON.stringify(modeArg)}; expected sync, async or both`);
  process.exit(2);
}

const socket = `w2bench-${process.pid}-${Date.now().toString(36)}`;
const dataDir = mkdtempSync(join(tmpdir(), 'codeman-bench-'));
const tmux = (...args) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8', timeout: 10000 });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: Number(percentile(sorted, 50).toFixed(3)),
    p95: Number(percentile(sorted, 95).toFixed(3)),
    p99: Number(percentile(sorted, 99).toFixed(3)),
    max: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
    mean: Number((sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length)).toFixed(3)),
  };
}

function cleanup() {
  try {
    tmux('kill-server');
  } catch {
    /* already gone */
  }
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(143);
});

try {
  execFileSync('tmux', ['-V'], { encoding: 'utf8' });
} catch {
  console.error('tmux is not available on PATH');
  process.exit(1);
}

// The instances are private: refuse to reuse a socket that already exists.
try {
  execFileSync('tmux', ['-L', socket, 'list-sessions'], {
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  console.error(`Refusing to use existing tmux socket ${socket}`);
  process.exit(1);
} catch {
  /* no server on this socket yet, which is what we want */
}

process.env.CODEMAN_TMUX_SOCKET = socket;
process.env.CODEMAN_DATA_DIR = dataDir;
const { TmuxManager } = await import('../../src/tmux-manager.ts');

// Six panes with enough output to scroll, each left in a sleeping shell so the
// pane stays alive for the whole run.
for (let i = 0; i < SESSIONS; i++) {
  const script =
    `for n in $(seq 1 500); do printf 'bench-%d line %d: the quick brown fox jumps over the lazy dog\\n' ${i} "$n"; done; ` +
    'exec sleep 600';
  tmux(
    'new-session',
    '-d',
    '-s',
    `codeman-${i.toString(16).padStart(8, '0')}`,
    '-x',
    '120',
    '-y',
    '32',
    '/bin/sh',
    '-c',
    script
  );
}
// Let every pane finish painting before the first measurement.
await sleep(300);
const names = Array.from({ length: SESSIONS }, (_, i) => `codeman-${i.toString(16).padStart(8, '0')}`);

/**
 * Sequential capture latency, round-robin over the panes.
 * Returns the per-call cost and the async-start cost (both ms).
 */
async function measureCapture(manager, asyncMode) {
  const captureFn = asyncMode ? 'capturePaneTextAsync' : 'capturePaneText';
  if (typeof manager[captureFn] !== 'function') {
    throw new Error(`TmuxManager.${captureFn} is not available on this tree`);
  }
  const callCost = [];
  const captureCost = [];
  let empty = 0;
  for (let i = 0; i < 10; i++) {
    // Warm-up: process/module caches, tmux server idle state.
    await manager[captureFn](names[i % SESSIONS]);
  }
  for (let i = 0; i < CAPTURE_ITERATIONS; i++) {
    const name = names[i % SESSIONS];
    const start = performance.now();
    const pending = manager[captureFn](name);
    const called = performance.now();
    const text = await pending;
    const done = performance.now();
    if (!text) empty++;
    callCost.push(called - start);
    captureCost.push(done - start);
  }
  return {
    call: stats(callCost),
    capture: stats(captureCost),
    empty,
  };
}

/**
 * Event-loop load: one 10 ms ticker asks for one capture per tick, exactly what
 * a screenful of sessions on their PANE_PROBE_MIN_INTERVAL_MS timers does to the
 * loop. Sync mode blocks the tick; async mode starts a child and returns.
 */
async function measureLoop(manager, asyncMode) {
  const captureFn = asyncMode ? 'capturePaneTextAsync' : 'capturePaneText';
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  let calls = 0;
  let completed = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  let index = 0;
  let stopped = false;
  const pending = [];

  const loop = async () => {
    while (!stopped) {
      const tickStart = performance.now();
      const name = names[index++ % SESSIONS];
      calls++;
      if (asyncMode) {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        const p = manager[captureFn](name).finally(() => {
          inFlight--;
          completed++;
        });
        pending.push(p);
      } else {
        manager[captureFn](name);
        completed++;
      }
      const rest = TICK_MS - (performance.now() - tickStart);
      await sleep(Math.max(0, rest));
    }
  };

  const runner = loop();
  while (performance.now() - start < LOAD_MS) await sleep(50);
  stopped = true;
  await runner;
  await Promise.allSettled(pending);
  const elapsedMs = performance.now() - start;
  const cpu = process.cpuUsage(cpuStart);
  histogram.disable();
  const cpuMs = (cpu.user + cpu.system) / 1000;
  return {
    calls,
    completed,
    maxInFlight: peakInFlight,
    cpuMs: Number(cpuMs.toFixed(1)),
    cpuPctOneCore: Number(((cpuMs / elapsedMs) * 100).toFixed(1)),
    loopDelayMs: {
      p50: Number((histogram.percentile(50) / 1e6).toFixed(3)),
      p95: Number((histogram.percentile(95) / 1e6).toFixed(3)),
      p99: Number((histogram.percentile(99) / 1e6).toFixed(3)),
      max: Number((histogram.max / 1e6).toFixed(3)),
    },
  };
}

/**
 * The real timer cadence: each live session probes once per
 * PANE_PROBE_MIN_INTERVAL_MS, staggered so they do not all fire on one tick.
 * Event-loop delay here is the latency a keystroke or WS write actually sees.
 */
async function measureProbeCadence(manager, asyncMode) {
  const captureFn = asyncMode ? 'capturePaneTextAsync' : 'capturePaneText';
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  const pending = [];
  let calls = 0;
  let stopped = false;
  const timers = [];

  const capture = (name) => {
    calls++;
    const result = manager[captureFn](name);
    if (result && typeof result.then === 'function') pending.push(result);
  };
  const schedule = (name, delay) => {
    const timer = setTimeout(() => {
      if (stopped) return;
      capture(name);
      schedule(name, PROBE_INTERVAL_MS);
    }, delay);
    timer.unref?.();
    timers.push(timer);
  };
  // One probe per session per interval, staggered by 40 ms.
  names.forEach((name, i) => schedule(name, PROBE_INTERVAL_MS + 40 * i));

  await sleep(PROBE_PHASE_MS);
  stopped = true;
  for (const timer of timers) clearTimeout(timer);
  const elapsedMs = performance.now() - start;
  histogram.disable();
  await Promise.allSettled(pending);
  const cpu = process.cpuUsage(cpuStart);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  return {
    calls,
    cpuMs: Number(cpuMs.toFixed(1)),
    cpuPctOneCore: Number(((cpuMs / elapsedMs) * 100).toFixed(2)),
    loopDelayMs: {
      p50: Number((histogram.percentile(50) / 1e6).toFixed(3)),
      p95: Number((histogram.percentile(95) / 1e6).toFixed(3)),
      p99: Number((histogram.percentile(99) / 1e6).toFixed(3)),
      max: Number((histogram.max / 1e6).toFixed(3)),
    },
  };
}

async function runMode(asyncMode) {
  // A fresh manager per mode, so no probe-level state carries over.
  const manager = new TmuxManager();
  const capture = await measureCapture(manager, asyncMode);
  const loop = await measureLoop(manager, asyncMode);
  const probeCadence = await measureProbeCadence(manager, asyncMode);
  return { mode: asyncMode ? 'async' : 'sync', capture, loop, probeCadence };
}

const results = [];
if (modeArg === 'sync' || modeArg === 'both') results.push(await runMode(false));
if (modeArg === 'async' || modeArg === 'both') {
  try {
    results.push(await runMode(true));
  } catch (err) {
    console.error(String(err?.message ?? err));
    process.exit(1);
  }
}

const report = {
  node: process.version,
  tmux: execFileSync('tmux', ['-V'], { encoding: 'utf8' }).trim(),
  sessions: SESSIONS,
  captureIterations: CAPTURE_ITERATIONS,
  loadMs: LOAD_MS,
  tickMs: TICK_MS,
  results,
};
console.log(JSON.stringify(report, null, 2));

for (const r of results) {
  console.log(
    `\n[${r.mode}] capture wall p50=${r.capture.capture.p50}ms p95=${r.capture.capture.p95}ms ` +
      `| call/block p50=${r.capture.call.p50}ms p95=${r.capture.call.p95}ms ` +
      `| loop delay p50=${r.loop.loopDelayMs.p50}ms p95=${r.loop.loopDelayMs.p95}ms ` +
      `p99=${r.loop.loopDelayMs.p99}ms max=${r.loop.loopDelayMs.max}ms ` +
      `| CPU ${r.loop.cpuMs}ms (${r.loop.cpuPctOneCore}% of one core)`
  );
  console.log(
    `[${r.mode}] probe cadence (${r.probeCadence.calls} captures/${PROBE_PHASE_MS}ms): ` +
      `loop delay p50=${r.probeCadence.loopDelayMs.p50}ms p95=${r.probeCadence.loopDelayMs.p95}ms ` +
      `p99=${r.probeCadence.loopDelayMs.p99}ms max=${r.probeCadence.loopDelayMs.max}ms ` +
      `| CPU ${r.probeCadence.cpuMs}ms (${r.probeCadence.cpuPctOneCore}%)`
  );
}
