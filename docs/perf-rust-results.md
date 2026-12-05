# Rust core POC — wave 1 + wave 2 results, wave 3 production activation

Status: wave 1 measured 2026-12-05 on `perf/wave1-rust-core` (worktree
`/tmp/opencode/codeman-wt/rust-core`); wave 2 (file walk) measured 2026-12-05 on
`perf/wave2-rust-walk` (worktree `/tmp/opencode/codeman-wt/rust-walk`); wave 3
(auto-activation, staged build and CI artifacts) landed on `perf/rust-prod`.
Owner: W4. Plan: [`docs/perf-rust-plan.md`](perf-rust-plan.md). Activation,
build and fallback details: [`docs/rust-core.md`](rust-core.md).

## Verdict

| Candidate                     | Result                                                                                      | Decision                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| JSONL transcript scan         | **2.05–2.42× faster**, identical parsed output, peak RSS 3 MB vs 96–1688 MB                 | **GO — auto-enabled** in `SubagentWatcher.getTranscript()` when a staged binary exists |
| Recursive walk + query match  | **13.5×** repo cold, **1.10–1.28×** on `node_modules`; exact parity after ICU collation     | **GO — auto-enabled** in the Files search route when a staged binary exists            |
| ANSI strip + pane analysis    | Cold 2.5–9.5×, but warm 0.83–1.19× on a real pane; sidecar spawn dominates per-capture work | **NO-GO for a sidecar** (a napi addon would need its own per-event proof)              |
| Image thumbnail decode/resize | Not measured                                                                                | Out of time; no recommendation                                                         |

The transcript scan and the file walk clear every gate on a real workload with exact parity. They
auto-enable when `dist/rust/codeman-core` is present and executable; `CODEMAN_RUST_CORE=0` forces
the JS path, and the JS path remains the fallback for every failure.

## Environment

- WSL2, 20 vCPU, 15 GB RAM, Linux 6.6 kernel
- Node `v22.23.5`, npm workspaces, `tsc` 5.9
- Rust `rustc 1.100.1` / `cargo 1.100.1`, release profile (`opt-level=3`, thin LTO, 1 codegen unit, stripped)
- Benchmarks run sequentially; p50/p95 are nearest-rank over 3–9 samples. The harness records exact
  commands, corpus metadata and raw payloads in `/tmp/opencode/rust-bench/results-wave2.json`
  (wave 1: `results-wave1.json`).

## Methodology

- **Cold**: one sidecar/process spawn per job, wall-clock includes process start and file read.
- **Warm**: one spawn, the operation repeated inside the process (`--repeat`), timing taken from the
  program's internal clock and divided by the repeat count. This removes startup noise and shows the
  actual per-job work.
- **RSS**: `VmHWM` from `/proc/self/status` (Rust) or `process.resourceUsage().maxRSS` (Node), peak
  over the run.
- **Parity**: both implementations consume the same input and must produce the same counts, match
  hash / parsed entries. A mismatch is reported as `FAIL` and fails the harness.
- **Matcher**: the Rust walk implements the same semantics as `src/utils/file-query.ts`: trimmed
  case-insensitive substring, or an anchored `*`/`?` glob, never a RegExp. The walk mirrors the
  Files-panel BFS, 5,000-node/1,000-match caps, excluded/hidden folders, and directories-first sort;
  names sort with an ICU4X collator in the locale Node reports. It uses `std::fs::read_dir` in a BFS
  rather than `jwalk`, because the route contract includes per-directory caps and order; a parallel
  walk cannot reproduce that selection.
- **Regex adaptation**: the Rust `regex` crate is linear-time and rejects lookaround, so the codex
  `blockedLine` pattern's `(?=[a-z←])` was rewritten as a consumed `[a-z←]` for both sides. The
  working pattern and strip pattern are unchanged.

### Data

- **Transcripts.** This WSL environment has no `~/.claude/projects` directory. The corpus is built
  from the real opencode session store (`~/.local/share/opencode/opencode.db`: 43 messages, 166
  parts, real text/reasoning/tool payloads), reshaped to Claude JSONL entries, plus the real
  `tool_calls.jsonl` (272 KB) and `session-lifecycle.jsonl` (19 KB) logs. The real line payloads are
  repeated to the 200 MB bound; repetition only fills bytes, it does not change per-line parsing
  cost. **This is a real-data limitation and should be re-run on a box with Claude transcripts
  before any wider rollout.**
- **File walk.** This worktree (1,790 files) and its shared `node_modules` (29,861 files), which is a
  symlink onto `/mnt/d` (WSL 9p). The 9p mount is much slower per `stat` than a native filesystem,
  which is why the `node_modules` rows are I/O-bound.
- **ANSI.** Live `tmux capture-pane -p -e` output from five sessions. The "real pane" row is the
  largest single capture (~6 KB in this run; live captures ranged 6–18 KB, the scale the server
  handles per read); the 5 MB row repeats real captures to measure the batch cost.

## Results

| Candidate  | Workload                              | Parity | JS p50  | JS p95  | Rust p50 | Rust p95 | Speedup | JS RSS MB | Rust RSS MB |
| ---------- | ------------------------------------- | ------ | ------- | ------- | -------- | -------- | ------- | --------- | ----------- |
| transcript | 200MB cold (readline)                 | PASS   | 1532.5  | 1678.4  | 738.7    | 912.7    | 2.07x   | 96.3      | 3.2         |
| transcript | 200MB warm (readline)                 | PASS   | 1332.7  | 1382.4  | 629.1    | 635.6    | 2.12x   | 99.5      | 3.3         |
| transcript | 200MB cold (readFile, current)        | PASS   | 1513.1  | 1756.3  | 738.7    | 912.7    | 2.05x   | 898.8     | 3.2         |
| transcript | 200MB warm (readFile, current)        | PASS   | 1519.4  | 1604.9  | 629.1    | 635.6    | 2.42x   | 1688.3    | 3.3         |
| file walk  | repo q=file-query cold                | PASS   | 67.1    | 83.7    | 3.72     | 5.49     | 18.04x  | 58.7      | 3.0         |
| file walk  | repo q=file-query warm                | PASS   | 28.5    | 29.8    | 1.85     | 2.00     | 15.44x  | 60.5      | 3.0         |
| file walk  | node_modules q=package.json caps cold | FAIL   | 7176.9  | 7236.6  | 6550.7   | 6555.2   | 1.10x   | 64.6      | 4.7         |
| file walk  | node_modules q=package.json caps warm | FAIL   | 7061.7  | 7120.1  | 5072.2   | 6469.9   | 1.39x   | 69.7      | 4.9         |
| file walk  | node_modules q=package.json full cold | FAIL   | 10965.3 | 15012.0 | 9039.1   | 11447.0  | 1.21x   | 68.0      | 3.6         |
| file walk  | node_modules q=package.json full warm | FAIL   | 9151.3  | 9706.9  | 7647.8   | 8813.7   | 1.20x   | 75.7      | 3.7         |
| ANSI pane  | real pane 6KB cold                    | PASS   | 30.2    | 34.5    | 3.17     | 4.14     | 9.53x   | 46.5      | 4.0         |
| ANSI pane  | real pane 6KB warm                    | PASS   | 0.04    | 0.05    | 0.05     | 0.06     | 0.83x   | 48.0      | 4.0         |
| ANSI pane  | 5MB repeated pane cold                | PASS   | 86.0    | 102.8   | 33.9     | 36.8     | 2.54x   | 90.0      | 13.2        |
| ANSI pane  | 5MB repeated pane warm                | PASS   | 24.1    | 25.0    | 22.1     | 22.9     | 1.09x   | 133.2     | 13.1        |

`Speedup` is JS p50 ÷ Rust p50; values above 1 mean Rust is faster. RSS is the peak of the
spawned process.

Timing includes other wave-1 worktrees running `tsc`/`vitest` on the same box; relative comparisons
remain valid, absolute p95s are noisier than the p50s.

### Wave 2 — file-walk parity and before/after

Wave 1 rejected the walk because the Rust byte-order sort diverged from the production
`localeCompare` sort, and the cap therefore kept a different subset on `node_modules` (584 JS
matches vs 529 Rust matches). Wave 2 gives the Rust side an ICU4X collator built from the same
locale Node reports (`Intl.Collator().resolvedOptions().locale`, usually `en-US`) and keeps the
sort stable within equal names. The bridge also rebuilds each match object in the route's property
order because serde serializes JSON object keys alphabetically. The harness now passes that locale
to Rust explicitly, so it is reproducible on a non-en-US box.

| Workload                              | Wave 1 parity | Wave 2 parity | Wave 1 speedup | Wave 2 speedup |
| ------------------------------------- | ------------- | ------------- | -------------- | -------------- |
| repo q=file-query cold                | PASS          | PASS          | 18.04×         | 13.54×         |
| repo q=file-query warm                | PASS          | PASS          | 15.44×         | 9.45×          |
| node_modules q=package.json caps cold | FAIL          | **PASS**      | 1.10×          | 1.28×          |
| node_modules q=package.json caps warm | FAIL          | **PASS**      | 1.39×          | 1.10×          |
| node_modules q=package.json full cold | FAIL          | **PASS**      | 1.21×          | 1.12×          |
| node_modules q=package.json full warm | FAIL          | **PASS**      | 1.20×          | 1.10×          |

Wave-2 run (all rows PASS, including transcript and ANSI):

| Candidate  | Workload                              | Parity | JS p50 | JS p95 | Rust p50 | Rust p95 | Speedup | JS RSS MB | Rust RSS MB |
| ---------- | ------------------------------------- | ------ | ------ | ------ | -------- | -------- | ------- | --------- | ----------- |
| transcript | 200MB cold (readline)                 | PASS   | 1335.9 | 1345.0 | 600.6    | 605.8    | 2.22x   | 96.8      | 3.2         |
| transcript | 200MB warm (readline)                 | PASS   | 1271.5 | 1297.0 | 593.8    | 594.0    | 2.14x   | 101.4     | 3.3         |
| transcript | 200MB cold (readFile, current)        | PASS   | 1404.3 | 1612.5 | 600.6    | 605.8    | 2.34x   | 898.6     | 3.2         |
| transcript | 200MB warm (readFile, current)        | PASS   | 1573.3 | 1652.3 | 593.8    | 594.0    | 2.65x   | 1688.9    | 3.3         |
| file walk  | repo q=file-query cold                | PASS   | 62.7   | 67.4   | 4.63     | 4.96     | 13.54x  | 58.6      | 3.4         |
| file walk  | repo q=file-query warm                | PASS   | 25.8   | 26.9   | 2.74     | 2.85     | 9.45x   | 60.7      | 3.4         |
| file walk  | node_modules q=package.json caps cold | PASS   | 4368.5 | 4398.6 | 3416.9   | 3539.2   | 1.28x   | 66.3      | 5.1         |
| file walk  | node_modules q=package.json caps warm | PASS   | 3984.4 | 4133.3 | 3617.2   | 3820.8   | 1.10x   | 72.4      | 5.3         |
| file walk  | node_modules q=package.json full cold | PASS   | 7367.5 | 7376.1 | 6574.8   | 6753.7   | 1.12x   | 68.2      | 4.0         |
| file walk  | node_modules q=package.json full warm | PASS   | 6930.0 | 6954.3 | 6317.9   | 6353.8   | 1.10x   | 78.0      | 4.1         |
| ANSI pane  | real pane 17KB cold                   | PASS   | 30.3   | 35.6   | 3.14     | 4.65     | 9.66x   | 46.7      | 4.1         |
| ANSI pane  | real pane 17KB warm                   | PASS   | 0.10   | 0.11   | 0.08     | 0.08     | 1.19x   | 48.3      | 4.0         |
| ANSI pane  | 5MB repeated pane cold                | PASS   | 84.9   | 91.0   | 28.9     | 31.9     | 2.94x   | 91.8      | 14.6        |
| ANSI pane  | 5MB repeated pane warm                | PASS   | 24.8   | 24.9   | 22.6     | 22.8     | 1.10x   | 136.5     | 14.6        |

The cold/warm speedup dip on the repo row is the collator itself: every folder now sorts with ICU
instead of a byte comparison. It remains comfortably above the 30% gate on a native filesystem.
`node_modules` is I/O-bound and unchanged within noise; its importance is that parity now holds, so
the cap keeps the same subset as JS. Raw payloads: `/tmp/opencode/rust-bench/results-wave2.json`
(wave 1 kept at `results-wave1.json`).

## Go/no-go detail

### 1. JSONL transcript scan — GO

The existing `SubagentWatcher.getTranscript()` reads the whole file with `readFile`, splits every
line, and `JSON.parse`s each one on the event loop. The sidecar does one batch job: `serde_json` per
line, optional last-N ring, one stdout response. It wins 2.05–2.42× warm and cold, and peak RSS
falls from 96 MB (readline) / 899–1,688 MB (current readFile) to ~3 MB because Node no longer
materialises the whole file and every parsed object at once. Parsed output matches exactly;
malformed lines are skipped the same way. A pure-JS switch to readline would cut the memory peak
to ~96 MB but still leaves the warm parse 2.1× slower, so the Rust win is not just a memory fix.

Shipped integration:

- `crates/codeman-core/` — release sidecar (`scan-transcript`, `walk`, `ansi`, plus the `job` NDJSON
  protocol). Unit tests for matcher glob semantics, walk caps, transcript limits and ANSI strip.
- `src/utils/rust-core.ts` — activation, binary resolution, one-job spawn, timeout/output caps, and
  strict `ok:true` validation. Any failure returns `null`.
- `src/subagent-watcher.ts` — one branch in `getTranscript()`; the original JS path below it is
  untouched.
- `scripts/build-rust.mjs` — optional release build, staging into `dist/rust/`, and a `--check`
  fingerprint that proves the staged binary matches the current sources. `npm run build` calls it
  only when cargo is present and never fails because of it.
- `.github/workflows/rust-prebuilt.yml` — native linux-x64/arm64 and macos-x64/arm64 artifacts.
- `test/rust-core-integration.test.ts`, `test/rust-core-activation.test.ts`,
  `test/build-rust-script.test.ts` — protocol parity, every activation state, fallbacks, auto-staged
  binary activation, and build/check behavior.

Binary resolution (no `package.json` change):

1. `CODEMAN_RUST_CORE_BIN` (authoritative when set, for tests/ops);
2. `<repo>/dist/rust/codeman-core` (staged build/artifact layout);
3. `<repo>/target/release/codeman-core` (`cargo build --release` workspace);
4. `<repo>/crates/codeman-core/target/release/codeman-core` (standalone crate build).

With `CODEMAN_RUST_CORE` unset, the first candidate is used only when it is executable; `0`/`false`
opts out and `1`/`true` opts in regardless of the binary. Full behavior is in
[`docs/rust-core.md`](rust-core.md).

The integration is **one spawn per `getTranscript` call**, never per PTY chunk or timer. That call
backs a user-triggered transcript view, so a ~3 ms spawn is below the request's noise floor. A
per-event path (tail on every file change) would not use a sidecar.

### 2. Recursive walk + query match — GO after wave-2 parity fix

Wave 1 was blocked by ordering parity, not correctness of the walk itself. The production JS sorts
each folder with `String.prototype.localeCompare` (ICU collation: case-folded primary order,
lowercase before uppercase, punctuation classes); the wave-1 Rust sort was byte order. On
`node_modules` the full walk returned the same 734 matches in a different order, and with the
5,000-node cap it returned only 529 of the 584 JS matches because the cap kept a different subset.
Files-panel results render in server order and the cap decides _which_ matches exist, so that was a
behavioural difference.

Wave 2 fixes it in the sidecar:

- `icu_collator`/`icu_locale_core` build the per-folder collator from the locale Node reports, so
  the comparator matches V8's default `localeCompare`; the sort is stable, so collation ties keep
  readdir order exactly as JS's stable `Array#sort` does.
- `src/utils/rust-file-walk.ts` is the bridge. It validates the payload strictly and rebuilds
  each match in the route's property order (`name`, `path`, `type`, `size`, `extension`) because
  serde sorts JSON object keys; the route compares/renders the same bytes either way.
- `src/web/routes/file-routes.ts` calls it only in search mode, only for a walk inside the session's
  workspace (outside worktrees keep the absolute-path JS branch and a non-numeric `depth` falls
  back). It auto-enables when a staged binary exists; `CODEMAN_RUST_CORE=0` opts out. Missing binary,
  spawn error, non-zero exit, timeout, malformed stdout, `ok:false`, or a malformed payload all
  return `null` and run the untouched JS walk.
- `test/rust-file-walk.test.ts` compares the full route payload with the flag off vs on for
  `file-query`, `package.json` and `*.test.ts` over the repo, plus a depth-bounded `node_modules`
  sample; it asserts the exact path list, order, counts and `truncated`. It also covers every
  fallback mode through the real route and the helper timeout.
- The Rust `walk` request gained an optional `locale`; the CLI accepts `--locale`. The release binary
  is still built locally and resolved from the same four locations, with no `package.json` change.

### 3. ANSI strip + pane analysis — NO-GO for a sidecar

A real pane is ~6 KB in this run (6–18 KB across captures). Node's regex `stripAnsi` plus the
working/blocked/trust tests take ~0.04 ms warm; Rust takes ~0.05 ms, and a cold spawn costs ~3 ms.
The 5 MB cold row is faster only because process startup is amortised over a large batch, and even
warm it is only ~1.09×. The plan already says per-event work needs a napi addon; this data does not
justify one.

### 4. Image thumbnails — not measured

No time remained after the three primary candidates and the integration. `jpeg-js`/`heic-decode`
versus the Rust `image` crate remains an open follow-up.

## Risks and limits

- **No published artifact.** `scripts/build-rust.mjs` stages a local binary and the CI workflow
  uploads four platform artifacts, but nothing is committed to git and `npm install` does not build
  Rust. A machine with no staged binary (and no cargo build) simply uses JS; a release needs to
  download the matching artifact or run the build. `dist/` is gitignored.
- **Transcript corpus.** No Claude `agent-*.jsonl` existed on this box; see the data section. The
  parse result is schema-real, but the byte volume is repeated real payloads.
- **One request at a time.** The sidecar has no daemon; concurrent transcript views or file searches
  each spawn a process. That is bounded by the user action and by the timeout / 64 MB stdout cap.
- **Serialization tax.** The sidecar returns parsed entries as JSON; Node parses that response again.
  The measured win already includes this round trip, but a napi addon could remove it if a per-event
  need appears.
- **Timeout behaviour.** A hung binary is SIGKILLed (10 s for transcripts, 20 s for the walk) and the
  JS path runs; the caller never sees an error from the Rust attempt.
- **Collation is data-version-dependent.** ICU4X and V8 may bundle different ICU/Unicode versions.
  The fixed corpora (18,531 real names, this repo, the full `node_modules` tree) match exactly; an
  exotic filename that collates differently in those versions is the residual parity risk. The
  bridge falls back only on malformed output, not on a merely different order.
- **Mount stalls are timing-dependent.** The JS probe returns `unknown` after its own timeout while
  Rust's blocking `metadata` may wait and then succeed. On a dead/slow mount the two can read
  different amounts before their respective caps; the sidecar's overall timeout makes the route
  fall back to the JS walk in that case.

## Reproduce

```bash
export PATH="$HOME/.cargo/bin:$PATH"
node scripts/build-rust.mjs
node scripts/build-rust.mjs --check
node scripts/bench/rust-vs-js.mjs --runs 5
npx vitest run --config config/vitest.ci.config.ts \
  test/rust-core-activation.test.ts test/build-rust-script.test.ts \
  test/rust-core-integration.test.ts test/rust-file-walk.test.ts
npx tsc --noEmit
```

Use `--quick` for a 20 MB transcript / 1 MB pane smoke run. `--no-build` reuses the release binary.
