#!/usr/bin/env node
/**
 * @fileoverview Cold-start benchmark for the Codeman CLI entry script.
 *
 * Measures wall-clock p50/p95 over N fresh `node dist/index.js <command>` runs
 * (each run is a cold process, so this is dominated by module loading), plus
 * peak RSS from `/usr/bin/time -v` when it is available.
 *
 * Usage:
 *   node scripts/bench/boot.mjs [--runs N] [--label before] [--json]
 *
 * Exit code 0 always unless the entry script itself cannot be found; this is a
 * measurement, not a CI gate.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENTRY = join(ROOT, 'dist', 'index.js');

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
}

const RUNS = Number(option('--runs', '15'));
const LABEL = option('--label', 'current');
const JSON_OUT = args.includes('--json');

if (!Number.isInteger(RUNS) || RUNS < 1) {
  console.error(`Invalid --runs: ${RUNS}`);
  process.exit(2);
}
if (!existsSync(ENTRY)) {
  console.error(`Missing ${ENTRY}. Run \`npx tsc\` (or npm run build) first.`);
  process.exit(2);
}

const COMMANDS = [
  { name: '--version', args: ['--version'] },
  { name: '--help', args: ['--help'] },
  { name: 'web --help', args: ['web', '--help'] },
];

/** Nearest-rank percentile over an already sorted ascending array. */
function percentile(sorted, p) {
  if (sorted.length === 0) return NaN;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))];
}

function timeOnce(commandArgs) {
  const started = process.hrtime.bigint();
  const result = spawnSync(process.execPath, [ENTRY, ...commandArgs], {
    cwd: ROOT,
    stdio: 'ignore',
    timeout: 120_000,
  });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  if (result.error) throw result.error;
  return { elapsedMs, status: result.status };
}

/**
 * Peak RSS of one run via GNU time. Returns undefined on a platform without it,
 * so the timing table still renders. GNU time's own stdout/stderr are captured;
 * the child's output is discarded.
 */
function measureRss(commandArgs) {
  const started = process.hrtime.bigint();
  const result = spawnSync('/usr/bin/time', ['-v', process.execPath, ENTRY, ...commandArgs], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 120_000,
    env: process.env,
  });
  if (result.error || typeof result.stderr !== 'string') return undefined;
  const match = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(result.stderr);
  if (!match) return undefined;
  return {
    rssMb: Number(match[1]) / 1024,
    elapsedMs: Number(process.hrtime.bigint() - started) / 1e6,
  };
}

function packageVersion() {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version;
}

const rows = [];
for (const command of COMMANDS) {
  // One untimed warm-up so the page cache and Node's own code cache settle.
  timeOnce(command.args);

  const samples = [];
  for (let i = 0; i < RUNS; i++) {
    const { elapsedMs, status } = timeOnce(command.args);
    if (status !== 0) {
      console.error(`[boot] ${LABEL} ${command.name} exited ${status}`);
      process.exitCode = 1;
    }
    samples.push(elapsedMs);
  }
  samples.sort((a, b) => a - b);

  const rss = measureRss(command.args);
  rows.push({
    command: command.name,
    runs: RUNS,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    min: samples[0],
    max: samples[samples.length - 1],
    rssMb: rss?.rssMb,
  });
}

const report = {
  label: LABEL,
  version: packageVersion(),
  entry: ENTRY,
  node: process.versions.node,
  platform: `${process.platform}-${process.arch}`,
  cpus: cpus().length,
  runs: RUNS,
  rows,
};

if (JSON_OUT) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const pad = (value, width) => String(value).padStart(width);
  console.log(`\n[boot] ${LABEL} — codeman ${report.version} ${report.node} ${report.platform}, ${report.cpus} vCPU`);
  console.log(`[boot] ${RUNS} cold runs per command, entry dist/index.js\n`);
  console.log(
    `  ${'command'.padEnd(12)} ${pad('p50', 8)} ${pad('p95', 8)} ${pad('min', 8)} ${pad('max', 8)} ${pad('RSS', 8)}`
  );
  console.log(`  ${'-'.repeat(60)}`);
  for (const row of rows) {
    const rss = row.rssMb === undefined ? 'n/a' : `${row.rssMb.toFixed(1)}MB`;
    console.log(
      `  ${row.command.padEnd(12)} ${pad(`${row.p50.toFixed(1)}ms`, 8)} ${pad(`${row.p95.toFixed(1)}ms`, 8)} ${pad(
        `${row.min.toFixed(1)}ms`,
        8
      )} ${pad(`${row.max.toFixed(1)}ms`, 8)} ${pad(rss, 8)}`
    );
  }
  console.log('');
}
