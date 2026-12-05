#!/usr/bin/env node
/**
 * JavaScript side of the Rust-vs-JS benchmark. Each operation mirrors the
 * production JS path it is measured against, and the response shape mirrors
 * `crates/codeman-core` so the harness can compare results byte-for-byte.
 *
 * Usage:
 *   node js-impl.mjs scan-transcript --file F [--reader readline|readfile] [--mode summary|entries] [--limit N] [--repeat N]
 *   node js-impl.mjs walk --root R [--display-root D] --query Q [--max-depth N] [--max-files N] [--max-matches N] [--include-hidden] [--exclude a,b] [--hash-only] [--repeat N]
 *   node js-impl.mjs ansi --file F [--tail-lines N] [--repeat N]
 */
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
const command = args[0];
const hasFlag = (name) => args.includes(name);
const arg = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const argInt = (name) => {
  const value = arg(name);
  return value === undefined ? undefined : Number.parseInt(value, 10);
};
const repeat = Math.max(1, argInt('--repeat') ?? 1);

const DEFAULT_EXCLUDES = [
  '.git',
  'node_modules',
  'dist',
  'build',
  '__pycache__',
  '.cache',
  '.next',
  '.nuxt',
  'coverage',
  '.venv',
  'venv',
  '.tox',
  'target',
  'vendor',
];
const MAX_WALK_ENTRIES_READ = 250_000;

function summarizeEntry(entry, summary) {
  if (typeof entry.type === 'string') summary.types[entry.type] = (summary.types[entry.type] ?? 0) + 1;
  if (typeof entry.message?.role === 'string') {
    summary.roles[entry.message.role] = (summary.roles[entry.message.role] ?? 0) + 1;
  }
  if (Array.isArray(entry.message?.content)) {
    for (const block of entry.message.content) {
      if (block?.type === 'tool_use' && typeof block.name === 'string') {
        summary.tools[block.name] = (summary.tools[block.name] ?? 0) + 1;
      }
    }
  }
  if (typeof entry.timestamp === 'string') {
    if (summary.firstTimestamp === null) summary.firstTimestamp = entry.timestamp;
    summary.lastTimestamp = entry.timestamp;
  }
}

async function scanTranscript(file, reader, mode, limit, iterations) {
  const wantEntries = mode === 'entries';
  const keep = limit && limit > 0 ? limit : undefined;
  let last;
  const started = performance.now();
  for (let iteration = 0; iteration < iterations; iteration++) {
    const summary = {
      bytes: 0,
      lines: 0,
      parsed: 0,
      malformed: 0,
      types: {},
      roles: {},
      tools: {},
      firstTimestamp: null,
      lastTimestamp: null,
    };
    const entries = [];
    const consume = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      summary.lines++;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        summary.malformed++;
        return;
      }
      summary.parsed++;
      summarizeEntry(entry, summary);
      if (wantEntries) {
        entries.push(entry);
        if (keep && entries.length > keep) entries.shift();
      }
    };

    if (reader === 'readfile') {
      // The current SubagentWatcher.getTranscript() path: read whole file, split, parse.
      const content = await readFile(file, 'utf8');
      summary.bytes = Buffer.byteLength(content);
      for (const line of content.split('\n')) consume(line);
    } else {
      // The candidate path named in the assignment: readline + JSON.parse.
      summary.bytes = (await stat(file)).size;
      const stream = createReadStream(file, { encoding: 'utf8' });
      const rl = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of rl) consume(line);
    }
    last = wantEntries ? { ...summary, entries } : summary;
  }
  return { ...last, elapsed_ms: performance.now() - started, iterations, max_rss_kb: process.resourceUsage().maxRSS };
}

function compileMatcher(query) {
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 256) return null;
  const matchesPath = trimmed.includes('/');
  if (trimmed.includes('*') || trimmed.includes('?')) {
    const pattern = trimmed.toLowerCase();
    return (name, relativePath) => globMatch(pattern, matchesPath ? relativePath.toLowerCase() : name.toLowerCase());
  }
  const needle = trimmed.toLowerCase();
  return (name, relativePath) => (matchesPath ? relativePath : name).toLowerCase().includes(needle);
}

function globMatch(pattern, text) {
  let p = 0;
  let t = 0;
  let starP = -1;
  let starT = -1;
  while (t < text.length) {
    const pc = p < pattern.length ? pattern[p] : '';
    if (pc === '?' || (pc !== '' && pc === text[t])) {
      p++;
      t++;
    } else if (pc === '*') {
      starP = p++;
      starT = t;
    } else if (starP !== -1) {
      p = starP + 1;
      t = ++starT;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

function relativeString(root, full) {
  return path.relative(root, full);
}

function fnv1a(hash, bytes) {
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash;
}

function renderHash(matches) {
  let hash = 0xcbf29ce484222325n;
  for (const item of matches) {
    hash = fnv1a(hash, Buffer.from(item.path, 'utf8'));
    hash = fnv1a(hash, Uint8Array.of(0));
  }
  return hash.toString(16).padStart(16, '0');
}

async function walkOnce({
  root,
  displayRoot,
  matcher,
  includeHidden,
  excludes,
  maxDepth,
  maxFiles,
  maxMatches,
  hashOnly,
}) {
  const matches = [];
  let totalFiles = 0;
  let totalDirectories = 0;
  let entriesRead = 0;
  let truncated = false;
  const unread = [];

  const isListed = (entry) =>
    (includeHidden || !entry.name.startsWith('.')) && !(entry.isDirectory() && excludes.has(entry.name));

  const readWalkFolder = async (cursor, budgetLeft) => {
    if (cursor.depth > 1) {
      try {
        const info = await stat(cursor.dirPath);
        if (!info.isDirectory()) return 0;
      } catch {
        cursor.unanswered = true;
        return 0;
      }
    }
    let read;
    try {
      read = await readdir(cursor.dirPath, { withFileTypes: true });
    } catch {
      return 0;
    }
    const listed = read.filter(isListed).sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });
    cursor.more = listed.length > budgetLeft;
    cursor.entries = cursor.more ? listed.slice(0, budgetLeft) : listed;
    return read.length;
  };

  const walkTurnEnd = (entries, start, share) => {
    const end = Math.min(start + share, entries.length);
    let firstFile = start;
    while (firstFile < end && entries[firstFile].isDirectory()) firstFile++;
    return firstFile + Math.floor((end - firstFile) / (firstFile - start + 1));
  };

  const queue = [{ dirPath: root, depth: 1, entries: undefined, index: 0, more: false, unanswered: false }];
  while (queue.length > 0 && totalFiles + totalDirectories < maxFiles && matches.length < maxMatches) {
    const directoriesInRound = queue.length;
    const nodesPerDirectory = Math.max(1, Math.floor((maxFiles - totalFiles - totalDirectories) / directoriesInRound));
    for (let directoryIndex = 0; directoryIndex < directoriesInRound; directoryIndex++) {
      if (totalFiles + totalDirectories >= maxFiles || matches.length >= maxMatches) break;
      const cursor = queue.shift();
      if (!cursor) break;
      if (cursor.depth > maxDepth) {
        truncated = true;
        continue;
      }
      if (!cursor.entries) {
        if (entriesRead >= MAX_WALK_ENTRIES_READ) {
          unread.push(cursor);
          continue;
        }
        entriesRead += await readWalkFolder(cursor, maxFiles - totalFiles - totalDirectories);
        if (cursor.unanswered) unread.push(cursor);
        if (!cursor.entries) continue;
      }
      const endIndex = walkTurnEnd(cursor.entries, cursor.index, nodesPerDirectory);
      while (cursor.index < endIndex && totalFiles + totalDirectories < maxFiles && matches.length < maxMatches) {
        const entry = cursor.entries[cursor.index++];
        const fullPath = path.join(cursor.dirPath, entry.name);
        const listedPath = relativeString(root, fullPath);
        const displayPath = relativeString(displayRoot, fullPath);
        if (entry.isDirectory()) {
          totalDirectories++;
          if (matcher(entry.name, listedPath)) {
            matches.push({ name: entry.name, path: displayPath, type: 'directory' });
          }
          queue.push({
            dirPath: fullPath,
            depth: cursor.depth + 1,
            entries: undefined,
            index: 0,
            more: false,
            unanswered: false,
          });
        } else {
          totalFiles++;
          if (matcher(entry.name, listedPath)) {
            let size;
            try {
              size = (await stat(fullPath)).size;
            } catch {
              // skip size
            }
            matches.push({
              name: entry.name,
              path: displayPath,
              type: 'file',
              size,
              extension: entry.name.includes('.') ? entry.name.split('.').pop()?.toLowerCase() : undefined,
            });
          }
        }
      }
      if (cursor.index < cursor.entries.length || cursor.more) queue.push(cursor);
    }
  }
  if (queue.length > 0 || unread.length > 0) truncated = true;

  const hash = renderHash(matches);
  return {
    matches: hashOnly ? [] : matches,
    totalFiles,
    totalDirectories,
    entriesRead,
    truncated,
    matchCount: matches.length,
    hash,
  };
}

async function walk(input, iterations) {
  const matcher = compileMatcher(input.query);
  if (!matcher) {
    return {
      matches: [],
      totalFiles: 0,
      totalDirectories: 0,
      entriesRead: 0,
      truncated: false,
      matchCount: 0,
      hash: '0000000000000000',
    };
  }
  let last;
  const started = performance.now();
  for (let iteration = 0; iteration < iterations; iteration++) {
    last = await walkOnce({ ...input, matcher });
  }
  return { ...last, elapsed_ms: performance.now() - started, iterations, max_rss_kb: process.resourceUsage().maxRSS };
}

const ANSI_PATTERN = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[=>])/g;
const WORKING_PATTERN = /…\s*\((?:\d+h\s+)?(?:\d+m\s+)?\d+s\b|esc to interrupt/;
const BLOCKED_PATTERN = new RegExp(
  String.raw`(?:^|\n) {0,4}› \d\. [\s\S]*\n {2}(?:Press enter to confirm|tab (?:to add|or esc to clear) notes|enter continue)(?:[^\n]|\n {2}[a-z←]){0,120}(?:cancel|interrupt|quit|back|answer|all)$`
);

async function ansi(file, tailLines, iterations) {
  const text = await readFile(file, 'utf8');
  const bytes = Buffer.byteLength(text);
  let last;
  const started = performance.now();
  for (let iteration = 0; iteration < iterations; iteration++) {
    const stripped = text.replace(ANSI_PATTERN, '');
    const workingHits = stripped.match(WORKING_PATTERN)?.length ?? 0;
    const rows = stripped
      .split('\n')
      .map((row) => row.trimEnd())
      .filter((row) => row !== '');
    const tail = rows.slice(-Math.max(1, tailLines)).join('\n');
    const lower = stripped.toLowerCase();
    last = {
      bytes,
      strippedBytes: Buffer.byteLength(stripped),
      workingHits,
      blocked: BLOCKED_PATTERN.test(tail),
      trust:
        lower.includes('trustthisfolder') ||
        lower.includes('trustthefiles') ||
        lower.includes('do you trust the files in this folder'),
      tailLines,
    };
  }
  return { ...last, elapsed_ms: performance.now() - started, iterations, max_rss_kb: process.resourceUsage().maxRSS };
}

async function main() {
  if (command === 'scan-transcript') {
    const file = arg('--file');
    if (!file) throw new Error('scan-transcript requires --file');
    const result = await scanTranscript(
      file,
      arg('--reader') ?? 'readline',
      arg('--mode') ?? 'summary',
      argInt('--limit'),
      repeat
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === 'walk') {
    const root = arg('--root');
    if (!root) throw new Error('walk requires --root');
    const extraExcludes = arg('--exclude')?.split(',').filter(Boolean) ?? [];
    const result = await walk(
      {
        root,
        displayRoot: arg('--display-root') ?? root,
        query: arg('--query') ?? '',
        maxDepth: argInt('--max-depth') ?? 5,
        maxFiles: argInt('--max-files') ?? 5000,
        maxMatches: argInt('--max-matches') ?? 1000,
        includeHidden: hasFlag('--include-hidden'),
        excludes: new Set([...DEFAULT_EXCLUDES, ...extraExcludes]),
        hashOnly: hasFlag('--hash-only'),
      },
      repeat
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (command === 'ansi') {
    const file = arg('--file');
    if (!file) throw new Error('ansi requires --file');
    const result = await ansi(file, argInt('--tail-lines') ?? 20, repeat);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(`js-impl: ${error.stack ?? error}`);
  process.exit(2);
});
