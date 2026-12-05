# Rust core POC — wave 1 results

Status: measured 2026-12-05 on `perf/wave1-rust-core` (worktree `/tmp/opencode/codeman-wt/rust-core`).
Owner: W4. Plan: [`docs/perf-rust-plan.md`](perf-rust-plan.md).

## Verdict

| Candidate                     | Result                                                                                      | Decision                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| JSONL transcript scan         | **2.05–2.42× faster**, identical parsed output, peak RSS 3 MB vs 96–1688 MB                 | **GO — integrated** in `SubagentWatcher.getTranscript()` behind `CODEMAN_RUST_CORE=1` |
| Recursive walk + query match  | 15–18× on this repo, but 1.10–1.39× on `node_modules` and result ordering diverges there    | **NO-GO for wave 1** (not integrated; follow-up)                                      |
| ANSI strip + pane analysis    | Cold 2.5–9.5×, but warm 0.83–1.09× on a real pane; sidecar spawn dominates per-capture work | **NO-GO for a sidecar** (a napi addon would need its own per-event proof)             |
| Image thumbnail decode/resize | Not measured                                                                                | Out of time; no recommendation                                                        |

Only the transcript scan cleared every gate on a real workload with exact parity, so it is the one
production integration in this branch. The JS path remains the default and the fallback.

## Environment

- WSL2, 20 vCPU, 15 GB RAM, Linux 6.6 kernel
- Node `v22.23.5`, npm workspaces, `tsc` 5.9
- Rust `rustc 1.100.1` / `cargo 1.100.1`, release profile (`opt-level=3`, thin LTO, 1 codegen unit, stripped)
- Benchmarks run sequentially; p50/p95 are nearest-rank over 3–9 samples. The harness records exact
  commands, corpus metadata and raw payloads in `/tmp/opencode/rust-bench/results.json`.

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
  Files-panel BFS, 5,000-node/1,000-match caps, excluded/hidden folders, and directories-first sort.
  It uses `std::fs::read_dir` in a BFS rather than `jwalk`, because the route contract includes
  per-directory caps and order; a parallel walk cannot reproduce that selection.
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

The harness exits non-zero when any row fails parity; the `node_modules` rows are expected to fail
until the walk's collation matches `localeCompare` (see below). Timing includes other wave-1
worktrees running `tsc`/`vitest` on the same box; relative comparisons remain valid, absolute p95s
are noisier than the p50s.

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
- `src/utils/rust-core.ts` — flag check, binary resolution, one-job spawn, timeout/output caps, and
  strict `ok:true` validation. Any failure returns `null`.
- `src/subagent-watcher.ts` — one branch in `getTranscript()`; the original JS path below it is
  untouched.
- `test/rust-core-integration.test.ts` — real binary parity (skipped when the release build is
  absent), fake-sidecar success, missing binary, non-zero exit, malformed stdout, `ok:false`,
  spawn failure, timeout, limit forwarding, and JS fallback.

Binary resolution (no `package.json` change):

1. `CODEMAN_RUST_CORE_BIN` (authoritative when set, for tests/ops);
2. `<repo>/dist/rust/codeman-core` (packaged layout);
3. `<repo>/target/release/codeman-core` (`cargo build --release` workspace);
4. `<repo>/crates/codeman-core/target/release/codeman-core` (standalone crate build).

The integration is **one spawn per `getTranscript` call**, never per PTY chunk or timer. That call
backs a user-triggered transcript view, so a ~3 ms spawn is below the request's noise floor. A
per-event path (tail on every file change) would not use a sidecar.

### 2. Recursive walk + query match — NO-GO for wave 1

The Rust walk is dramatically faster on the native worktree (15–18×, matching counts and hashes),
and it behaves correctly on the small deterministic cases. Two facts keep it out of this wave:

1. **Ordering parity.** The production JS sorts each folder with `String.prototype.localeCompare`
   (ICU collation: case-folded primary order, lowercase before uppercase, punctuation classes). The
   Rust POC sorts by byte order. On `node_modules` the full walk returns the same 734 matches but a
   different hash/order; with the 5,000-node cap it returns 529 of 584 matches because the traversal
   encounters a different subset before the cap. Files-panel results are rendered in server order,
   and the cap determines _which_ matches exist, so this is a behavioural difference, not cosmetic.
2. **Real larger-tree win.** On `node_modules` the walk is dominated by per-file `stat` over the 9p
   mount: 1.10–1.39×, below the 30% gate. Only the native repo clears the gate.

Follow-up: use an ICU-compatible collator (or sort in Node with `localeCompare` and accept an extra
pass), then re-run the `node_modules` row on a native filesystem. Do not ship the current comparator
as a production default.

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

- **No prebuilt artifact.** `target/release/codeman-core` is local build output; nothing is committed
  and `npm install` is unchanged. Production packaging (linux-x64/arm64 + macOS) is phase 4. Until a
  binary is placed in `dist/rust/`, the flag falls back to JS everywhere.
- **Transcript corpus.** No Claude `agent-*.jsonl` existed on this box; see the data section. The
  parse result is schema-real, but the byte volume is repeated real payloads.
- **One request at a time.** The sidecar has no daemon; concurrent transcript views each spawn a
  process. That is bounded by the user action and by the 10 s timeout / 64 MB stdout cap.
- **Serialization tax.** The sidecar returns parsed entries as JSON; Node parses that response again.
  The measured win already includes this round trip, but a napi addon could remove it if a per-event
  need appears.
- **Timeout behaviour.** A hung binary is SIGKILLed at 10 s and the JS path runs; the caller never
  sees an error from the Rust attempt.

## Reproduce

```bash
export PATH="$HOME/.cargo/bin:$PATH"
cargo build --release
node scripts/bench/rust-vs-js.mjs --runs 5
npx vitest run --config config/vitest.ci.config.ts test/rust-core-integration.test.ts
npx tsc --noEmit
```

Use `--quick` for a 20 MB transcript / 1 MB pane smoke run. `--no-build` reuses the release binary.
