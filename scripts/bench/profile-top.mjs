#!/usr/bin/env node
/**
 * @fileoverview Summarize a V8 .cpuprofile by self time.
 *
 *   node --cpu-prof --cpu-prof-dir=/tmp/prof scripts/bench/hotspots.mjs --case files-search
 *   node scripts/bench/profile-top.mjs /tmp/prof/CPU.*.cpuprofile [--top 25] [--url <substr>]
 *
 * `hitCount` is the number of samples whose leaf was that call frame, so the
 * share is self time, not inclusive time. Profiles are Chromium JSON; no deps.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const args = process.argv.slice(2);
let file = '';
let TOP = 25;
let URL_FILTER = '';
for (let index = 0; index < args.length; index++) {
  const arg = args[index];
  if (arg === '--top') TOP = Number.parseInt(args[++index], 10);
  else if (arg === '--url') URL_FILTER = args[++index] ?? '';
  else if (!arg.startsWith('--')) file = arg;
}

if (!file) {
  console.error('usage: profile-top.mjs <CPU.*.cpuprofile> [--top N] [--url substr]');
  process.exit(1);
}

let path = file;
try {
  readFileSync(path);
} catch {
  // Allow a directory: newest .cpuprofile wins.
  const newest = readdirSync(path)
    .filter((name) => name.endsWith('.cpuprofile'))
    .map((name) => ({ name, time: statSync(join(path, name)).mtimeMs }))
    .sort((a, b) => b.time - a.time)[0];
  if (!newest) throw new Error(`no .cpuprofile under ${path}`);
  path = join(path, newest.name);
}

const profile = JSON.parse(readFileSync(path, 'utf8'));
const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
const totalSamples = profile.nodes.reduce((sum, node) => sum + (node.hitCount ?? 0), 0);
if (!totalSamples) throw new Error('profile has no samples (was --cpu-prof passed?)');

function frameOf(node) {
  const frame = node.callFrame;
  const fn = frame.functionName || '(anonymous)';
  const url = frame.url || '(native)';
  return { fn, url, line: frame.lineNumber + 1, column: frame.columnNumber + 1 };
}

const byFunction = new Map();
const byUrl = new Map();
for (const node of profile.nodes) {
  const hits = node.hitCount ?? 0;
  if (!hits) continue;
  const frame = frameOf(node);
  if (URL_FILTER && !frame.url.includes(URL_FILTER)) continue;
  const key = `${frame.fn}\t${frame.url}:${frame.line}`;
  const previous = byFunction.get(key) ?? { ...frame, hits: 0 };
  previous.hits += hits;
  byFunction.set(key, previous);

  const urlKey = frame.url || '(native)';
  byUrl.set(urlKey, (byUrl.get(urlKey) ?? 0) + hits);
}

const rows = [...byFunction.values()].sort((a, b) => b.hits - a.hits).slice(0, TOP);
const width = Math.max(...rows.map((row) => row.fn.length), 8);
console.log(`profile ${basename(path)}  samples ${totalSamples}`);
console.log(`${'self%'.padStart(7)}  ${'samples'.padStart(8)}  function / location`);
for (const row of rows) {
  const share = ((row.hits / totalSamples) * 100).toFixed(2);
  const location = row.url === '(native)' ? '(native)' : `${row.url}:${row.line}`;
  console.log(`${share.padStart(6)}%  ${String(row.hits).padStart(8)}  ${row.fn.padEnd(width)}  ${location}`);
}

if (!URL_FILTER) {
  console.log('\nby script');
  for (const [url, hits] of [...byUrl.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    console.log(
      `${(((hits / totalSamples) * 100).toFixed(2) + '%').padStart(7)}  ${String(hits).padStart(8)}  ${url || '(native)'}`
    );
  }
}
