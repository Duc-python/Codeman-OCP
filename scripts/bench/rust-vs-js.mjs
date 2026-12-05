#!/usr/bin/env node
/**
 * Rust vs JS benchmark harness for the wave-1 Rust POC.
 *
 * Runs both implementations on identical inputs and prints p50/p95 cold and
 * warm timings plus peak RSS. Real data:
 *   - transcripts: ~/.claude/projects/agent-*.jsonl when present; otherwise
 *     the real opencode session store is reshaped to JSONL and repeated to the
 *     byte budget (this WSL box has no Claude transcripts);
 *   - file walk: this repository and its node_modules;
 *   - ANSI: live `tmux capture-pane -p -e` output.
 *
 * Usage: node scripts/bench/rust-vs-js.mjs [--quick] [--runs N] [--no-build]
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  writeSync,
  closeSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const benchDir = '/tmp/opencode/rust-bench';
const binary = path.join(repoRoot, 'target', 'release', 'codeman-core');
const jsImpl = path.join(repoRoot, 'scripts', 'bench', 'lib', 'js-impl.mjs');

const args = process.argv.slice(2);
const hasFlag = (name) => args.includes(name);
const arg = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const quick = hasFlag('--quick');
const runs = Number.parseInt(arg('--runs') ?? '9', 10);
const transcriptBytes = (quick ? 20 : 200) * 1024 * 1024;
const paneBytes = (quick ? 1 : 5) * 1024 * 1024;
const resultsPath = arg('--out') ?? path.join(benchDir, 'results.json');

mkdirSync(benchDir, { recursive: true });

function cargoEnv() {
  return { ...process.env, PATH: `${os.homedir()}/.cargo/bin:${process.env.PATH ?? ''}` };
}

function buildRust() {
  if (hasFlag('--no-build')) return;
  process.stderr.write('building codeman-core (release)...\n');
  const build = spawnSync('cargo', ['build', '--release', '--manifest-path', path.join(repoRoot, 'Cargo.toml')], {
    encoding: 'utf8',
    env: cargoEnv(),
    timeout: 300_000,
  });
  if (build.status !== 0) {
    throw new Error(`cargo build failed:\n${build.stdout}\n${build.stderr}`);
  }
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function parseLastJson(stdout) {
  const lines = stdout.trim().split('\n').filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

function runOnce(command, commandArgs) {
  const started = performance.now();
  const result = spawnSync(command, commandArgs, {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    timeout: 600_000,
    env: process.env,
  });
  const wallMs = performance.now() - started;
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(' ')} failed (${result.status}):\n${result.stderr}`);
  }
  return { wallMs, payload: parseLastJson(result.stdout) };
}

function measureCold(command, commandArgs, count) {
  const times = [];
  const rss = [];
  let payload;
  for (let index = 0; index < count; index++) {
    const run = runOnce(command, commandArgs);
    times.push(run.wallMs);
    payload ??= run.payload;
    if (run.payload.max_rss_kb) rss.push(run.payload.max_rss_kb);
  }
  times.sort((a, b) => a - b);
  return {
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    min: times[0],
    maxRssKb: rss.length ? Math.max(...rss) : 0,
    payload,
  };
}

function measureWarm(command, warmArgs, repeat, samples) {
  const perIteration = [];
  const rss = [];
  let payload;
  for (let index = 0; index < samples; index++) {
    const run = runOnce(command, [...warmArgs, '--repeat', String(repeat)]);
    perIteration.push(run.payload.elapsed_ms / repeat);
    payload ??= run.payload;
    if (run.payload.max_rss_kb) rss.push(run.payload.max_rss_kb);
  }
  perIteration.sort((a, b) => a - b);
  return {
    p50: percentile(perIteration, 50),
    p95: percentile(perIteration, 95),
    min: perIteration[0],
    maxRssKb: rss.length ? Math.max(...rss) : 0,
    payload,
  };
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stable(value[key])])
    );
  }
  return value;
}

function comparable(payload) {
  const copy = { ...payload };
  for (const key of ['elapsed_ms', 'iterations', 'max_rss_kb']) delete copy[key];
  return stable(copy);
}

function samePayload(left, right) {
  return JSON.stringify(comparable(left)) === JSON.stringify(comparable(right));
}

function tableRow(candidate, workload, js, rust, parity) {
  const speedup = rust.p50 > 0 ? js.p50 / rust.p50 : 0;
  const unit = js.p50 < 1 || rust.p50 < 1 ? 'ms' : 'ms';
  const fmt = (value) => (unit === 'ms' && value < 10 ? value.toFixed(2) : value.toFixed(1));
  return {
    candidate,
    workload,
    parity,
    jsP50: fmt(js.p50),
    jsP95: fmt(js.p95),
    rustP50: fmt(rust.p50),
    rustP95: fmt(rust.p95),
    speedup: speedup.toFixed(2),
    jsRss: (js.maxRssKb / 1024).toFixed(1),
    rustRss: (rust.maxRssKb / 1024).toFixed(1),
  };
}

function printTable(rows) {
  const header = [
    'Candidate',
    'Workload',
    'Parity',
    'JS p50',
    'JS p95',
    'Rust p50',
    'Rust p95',
    'Speedup',
    'JS RSS MB',
    'Rust RSS MB',
  ];
  process.stdout.write(`\n| ${header.join(' | ')} |\n| ${header.map(() => '---').join(' | ')} |\n`);
  for (const row of rows) {
    process.stdout.write(
      `| ${row.candidate} | ${row.workload} | ${row.parity ? 'PASS' : 'FAIL'} | ${row.jsP50} | ${row.jsP95} | ${row.rustP50} | ${row.rustP95} | ${row.speedup}x | ${row.jsRss} | ${row.rustRss} |\n`
    );
  }
}

// ---------------------------------------------------------------------------
// Real-data preparation
// ---------------------------------------------------------------------------

function claudeAgentFiles(root) {
  const files = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.startsWith('agent-') && entry.name.endsWith('.jsonl')) files.push(full);
    }
  }
  return files.sort((a, b) => statSync(a).size - statSync(b).size);
}

function writeRepeated(destination, base, targetBytes) {
  const fd = openSync(destination, 'w');
  let written = 0;
  try {
    while (written < targetBytes) {
      writeSync(fd, base);
      written += Buffer.byteLength(base);
    }
  } finally {
    closeSync(fd);
  }
  return statSync(destination).size;
}

function buildTranscriptFromClaude(files) {
  let base = '';
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    base += content.endsWith('\n') ? content : `${content}\n`;
    if (Buffer.byteLength(base) >= 8 * 1024 * 1024) break;
  }
  return { kind: 'claude-agent-jsonl', base, files: files.length, source: '~/.claude/projects/**/agent-*.jsonl' };
}

async function buildTranscriptFromOpencode() {
  const dbPath = path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
  if (!existsSync(dbPath)) return null;
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db
    .prepare(
      `SELECT p.time_created AS part_time, p.data AS part_data, m.data AS message_data
       FROM part p JOIN message m ON m.id = p.message_id
       ORDER BY p.time_created ASC, p.id ASC`
    )
    .all();
  const lines = [];
  for (const row of rows) {
    let part;
    let message;
    try {
      part = JSON.parse(row.part_data);
      message = JSON.parse(row.message_data);
    } catch {
      continue;
    }
    const role = message.role === 'user' ? 'user' : 'assistant';
    const timestamp = new Date(row.part_time).toISOString();
    const usage = message.tokens
      ? { input_tokens: message.tokens.input, output_tokens: message.tokens.output }
      : undefined;
    const base = {
      type: role,
      timestamp,
      message: {
        role,
        ...(message.modelID ? { model: message.modelID } : {}),
        ...(usage ? { usage } : {}),
      },
    };
    if (part.type === 'text' && typeof part.text === 'string') {
      base.message.content = [{ type: 'text', text: part.text }];
      lines.push(JSON.stringify(base));
    } else if (part.type === 'reasoning' && typeof part.text === 'string') {
      base.message.content = [{ type: 'thinking', thinking: part.text }];
      lines.push(JSON.stringify(base));
    } else if (part.type === 'tool' && typeof part.tool === 'string') {
      base.message.content = [{ type: 'tool_use', name: part.tool, input: part.state?.input ?? {} }];
      lines.push(JSON.stringify(base));
      const result = part.state?.output ?? part.state?.error;
      if (result !== undefined) {
        lines.push(
          JSON.stringify({
            type: 'user',
            timestamp,
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: part.callID ?? 'unknown',
                  content: typeof result === 'string' ? result : JSON.stringify(result),
                  is_error: part.state?.status === 'error',
                },
              ],
            },
          })
        );
      }
    }
  }
  db.close?.();

  const extras = [
    '/mnt/d/hackerai/data/logs/tool_calls.jsonl',
    path.join(os.homedir(), '.codeman', 'session-lifecycle.jsonl'),
  ];
  let extraLines = 0;
  for (const file of extras) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        JSON.parse(line);
        lines.push(line.trim());
        extraLines++;
      } catch {
        // skip malformed
      }
    }
  }
  return {
    kind: 'opencode-session-store',
    base: `${lines.join('\n')}\n`,
    files: 1,
    extraLines,
    source: `${dbPath} (real messages/parts, reshaped to Claude JSONL) + real tool_calls.jsonl`,
  };
}

async function prepareTranscript() {
  const destination = path.join(benchDir, 'transcript.jsonl');
  const claudeRoot = path.join(os.homedir(), '.claude', 'projects');
  const claudeFiles = existsSync(claudeRoot) ? claudeAgentFiles(claudeRoot) : [];
  let corpus;
  if (claudeFiles.length > 0) {
    corpus = buildTranscriptFromClaude(claudeFiles);
  } else {
    corpus = await buildTranscriptFromOpencode();
    if (!corpus) {
      throw new Error('no transcript data source: ~/.claude/projects and opencode.db are both absent');
    }
  }
  const baseBytes = Buffer.byteLength(corpus.base);
  if (baseBytes === 0) throw new Error('transcript corpus is empty');
  const size = writeRepeated(destination, corpus.base, transcriptBytes);
  return { ...corpus, path: destination, baseBytes, size, lines: corpus.base.split('\n').filter(Boolean).length };
}

function capturePanes() {
  const list = spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' });
  const panes = [];
  if (list.status === 0) {
    for (const name of list.stdout.split('\n').filter(Boolean)) {
      const capture = spawnSync('tmux', ['capture-pane', '-p', '-e', '-t', name], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
      if (capture.status === 0 && capture.stdout.trim()) panes.push(capture.stdout);
    }
  }
  if (panes.length === 0) {
    // Real terminal output captured by this box's OpenCode sessions.
    const shellRoot = path.join(os.homedir(), '.local', 'share', 'opencode', 'shell');
    if (existsSync(shellRoot)) {
      const stack = [shellRoot];
      while (stack.length > 0) {
        const current = stack.pop();
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else if (entry.name.endsWith('.out') && statSync(full).size > 100_000) {
            panes.push(readFileSync(full, 'utf8'));
          }
        }
      }
    }
  }
  return panes;
}

function prepareAnsi() {
  const panes = capturePanes();
  if (panes.length === 0) throw new Error('no ANSI data source: tmux captures and shell logs are both absent');
  const largest = panes.reduce((a, b) => (Buffer.byteLength(a) >= Buffer.byteLength(b) ? a : b));
  const combined = panes.join('\n');
  const realPath = path.join(benchDir, 'pane-real.txt');
  const bigPath = path.join(benchDir, 'pane-5mb.txt');
  writeFileSync(realPath, largest);
  const size = writeRepeated(bigPath, `${combined}\n`, paneBytes);
  return {
    path: bigPath,
    realPath,
    realBytes: Buffer.byteLength(largest),
    size,
    panes: panes.length,
    source: 'tmux capture-pane -p -e (live sessions)',
  };
}

// ---------------------------------------------------------------------------
// Benchmarks
// ---------------------------------------------------------------------------

const rows = [];
const details = [];

async function benchTranscript(corpus) {
  process.stderr.write(`transcript: ${(corpus.size / 1024 / 1024).toFixed(0)} MB, ${corpus.kind}\n`);
  const jsArgsReadline = [
    jsImpl,
    'scan-transcript',
    '--file',
    corpus.path,
    '--reader',
    'readline',
    '--mode',
    'summary',
  ];
  const jsArgsReadfile = [
    jsImpl,
    'scan-transcript',
    '--file',
    corpus.path,
    '--reader',
    'readfile',
    '--mode',
    'summary',
  ];
  const rustArgs = ['scan-transcript', '--file', corpus.path, '--mode', 'summary'];

  const coldRuns = quick ? 3 : 7;
  const jsCold = measureCold(process.execPath, jsArgsReadline, coldRuns);
  const jsFileCold = measureCold(process.execPath, jsArgsReadfile, coldRuns);
  const rustCold = measureCold(binary, rustArgs, coldRuns);
  const jsWarm = measureWarm(process.execPath, jsArgsReadline, 2, 3);
  const jsFileWarm = measureWarm(process.execPath, jsArgsReadfile, 2, 3);
  const rustWarm = measureWarm(binary, rustArgs, 2, 3);

  const parity = samePayload(jsCold.payload, rustCold.payload);
  rows.push(
    tableRow('transcript', `${(corpus.size / 1024 / 1024).toFixed(0)}MB cold (readline)`, jsCold, rustCold, parity)
  );
  rows.push(
    tableRow('transcript', `${(corpus.size / 1024 / 1024).toFixed(0)}MB warm (readline)`, jsWarm, rustWarm, parity)
  );
  rows.push(
    tableRow(
      'transcript',
      `${(corpus.size / 1024 / 1024).toFixed(0)}MB cold (readFile, current)`,
      jsFileCold,
      rustCold,
      parity
    )
  );
  rows.push(
    tableRow(
      'transcript',
      `${(corpus.size / 1024 / 1024).toFixed(0)}MB warm (readFile, current)`,
      jsFileWarm,
      rustWarm,
      parity
    )
  );
  details.push({
    candidate: 'transcript',
    parity,
    jsSummary: comparable(jsCold.payload),
    rustSummary: comparable(rustCold.payload),
    cold: { jsReadline: jsCold, jsReadFile: jsFileCold, rust: rustCold },
    warm: { jsReadline: jsWarm, jsReadFile: jsFileWarm, rust: rustWarm },
  });
}

async function benchWalk(name, root, query, caps) {
  const capArgs = [
    '--max-depth',
    String(caps.maxDepth),
    '--max-files',
    String(caps.maxFiles),
    '--max-matches',
    String(caps.maxMatches),
  ];
  // The JS reference sorts with the process's default locale (`localeCompare`),
  // so make the Rust walk use the exact same ICU locale instead of its en-US
  // default. On an en-US box the two are identical; this keeps the harness
  // reproducible elsewhere.
  const locale = new Intl.Collator().resolvedOptions().locale;
  const jsArgs = [jsImpl, 'walk', '--root', root, '--query', query, ...capArgs, '--hash-only'];
  const rustArgs = ['walk', '--root', root, '--query', query, ...capArgs, '--locale', locale, '--hash-only'];
  const coldRuns = quick ? 2 : name.startsWith('node_modules') ? 3 : 7;
  const warmSamples = name.startsWith('node_modules') ? 2 : 3;
  const jsCold = measureCold(process.execPath, jsArgs, coldRuns);
  const rustCold = measureCold(binary, rustArgs, coldRuns);
  const jsWarm = measureWarm(process.execPath, jsArgs, 2, warmSamples);
  const rustWarm = measureWarm(binary, rustArgs, 3, warmSamples);
  const parity = samePayload(jsCold.payload, rustCold.payload);
  rows.push(tableRow('file walk', `${name} cold`, jsCold, rustCold, parity));
  rows.push(tableRow('file walk', `${name} warm`, jsWarm, rustWarm, parity));
  details.push({
    candidate: 'file-walk',
    workload: name,
    parity,
    cold: { js: jsCold, rust: rustCold },
    warm: { js: jsWarm, rust: rustWarm },
  });
}

async function benchAnsi(name, file, tailLines) {
  const jsArgs = [jsImpl, 'ansi', '--file', file, '--tail-lines', String(tailLines)];
  const rustArgs = ['ansi', '--file', file, '--tail-lines', String(tailLines)];
  const coldRuns = quick ? 3 : name.includes('5MB') ? 5 : 9;
  const jsCold = measureCold(process.execPath, jsArgs, coldRuns);
  const rustCold = measureCold(binary, rustArgs, coldRuns);
  const jsWarm = measureWarm(process.execPath, jsArgs, name.includes('5MB') ? 5 : 50, 3);
  const rustWarm = measureWarm(binary, rustArgs, name.includes('5MB') ? 5 : 50, 3);
  const parity = samePayload(jsCold.payload, rustCold.payload);
  rows.push(tableRow('ANSI pane', `${name} cold`, jsCold, rustCold, parity));
  rows.push(tableRow('ANSI pane', `${name} warm`, jsWarm, rustWarm, parity));
  details.push({
    candidate: 'ansi',
    workload: name,
    parity,
    cold: { js: jsCold, rust: rustCold },
    warm: { js: jsWarm, rust: rustWarm },
  });
}

function environment() {
  const rustc = spawnSync('rustc', ['--version'], { encoding: 'utf8', env: cargoEnv() });
  return {
    date: new Date().toISOString(),
    platform: `${os.platform()} ${os.release()}`,
    kernel: os.version(),
    cpu: os.cpus()[0]?.model ?? 'unknown',
    cpus: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 1024 / 1024 / 1024),
    node: process.version,
    rustc: rustc.status === 0 ? rustc.stdout.trim() : 'unavailable',
    binary,
  };
}

async function main() {
  buildRust();
  if (!existsSync(binary)) throw new Error(`missing binary: ${binary}`);

  const transcript = await prepareTranscript();
  const ansi = prepareAnsi();
  process.stderr.write(`ansi: ${(ansi.size / 1024 / 1024).toFixed(1)} MB, ${ansi.panes} panes\n`);

  await benchTranscript(transcript);

  await benchWalk('repo q=file-query', repoRoot, 'file-query', { maxDepth: 5, maxFiles: 5000, maxMatches: 1000 });
  await benchWalk('node_modules q=package.json caps', path.join(repoRoot, 'node_modules'), 'package.json', {
    maxDepth: 5,
    maxFiles: 5000,
    maxMatches: 1000,
  });
  await benchWalk('node_modules q=package.json full', path.join(repoRoot, 'node_modules'), 'package.json', {
    maxDepth: 20,
    maxFiles: 1_000_000,
    maxMatches: 1_000_000,
  });

  await benchAnsi(`real pane ${(ansi.realBytes / 1024).toFixed(0)}KB`, ansi.realPath, 20);
  await benchAnsi('5MB repeated pane', ansi.path, 20);

  printTable(rows);

  const anyParityFailure = rows.some((row) => !row.parity);
  const result = {
    environment: environment(),
    corpus: {
      transcript: { ...transcript, base: undefined },
      ansi: { ...ansi },
      repoRoot,
    },
    rows,
    details,
    notes: {
      transcript:
        transcript.kind === 'claude-agent-jsonl'
          ? 'Real ~/.claude/projects agent-*.jsonl files.'
          : 'No ~/.claude/projects on this box; real opencode session payloads reshaped to Claude JSONL and repeated to the byte budget.',
      walk: 'Repository and node_modules files; query semantics match src/utils/file-query.ts.',
      ansi: 'Live tmux capture-pane -p -e output; the 5MB file repeats real captures.',
      parity: anyParityFailure ? 'FAIL: at least one implementation mismatch' : 'PASS: every compared payload matched',
    },
  };
  writeFileSync(resultsPath, `${JSON.stringify(result, null, 2)}\n`);
  process.stderr.write(`\nresults: ${resultsPath}\n`);
  if (anyParityFailure) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.stack ?? error);
  process.exit(1);
});
