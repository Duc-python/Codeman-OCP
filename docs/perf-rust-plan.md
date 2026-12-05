# Performance + Rust roadmap

Status: waves 1-3 merged and deployed (2026-12-05); wave 4 executing. Owner: lead session
`w1-CODEMAN-OCP: lead`.

## Goals

1. Make Codeman feel faster: lower terminal latency, lower idle CPU, faster startup, faster
   agent-facing operations.
2. Make agents finish work better: durable task assignment, reliable done signals, structured
   handoff back to the lead, and an inbox that can wake an idle worker.
3. Replace only the core paths that measurably win in Rust, with a JS fallback that keeps
   installs working on every platform.

Correctness beats speed. No behavioural change ships without its existing tests plus a measurement.

## Baseline (2026-12-05, WSL, 20 vCPU, 15 GB, tmux 3.4, Node 22.23.5)

| Metric | Value | How |
| --- | --- | --- |
| CLI boot, `node dist/index.js --version` | **2.39 s**, ~94 MB RSS | `/usr/bin/time`, single run |
| `tmux list-sessions` | 3.6 ms avg | 50 runs, private socket |
| `tmux capture-pane -p` | 3.1 ms avg | 50 runs, private socket |
| Live sessions during measurement | 4 | dashboard |

Known hotspots from the first read:

- `src/tmux-manager.ts` uses `execSync` on timer paths (`capturePaneText`, stats, pane-exit
  probes); 111 synchronous child-process calls repo-wide, 27 `execSync` in `tmux-manager.ts`.
  Each blocks the event loop, so terminal input and WebSocket writes queue behind it.
- `src/index.ts` / `src/cli.ts` import the whole server graph before parsing `--version`.
- Terminals already micro-batch (8 ms WS, 16-50 ms SSE); the remaining cost is capture + parsing.
- Agent-to-agent assignment is still one prompt at a time: there is no durable fan-out verb that
  writes a brief and starts several workers, so a lead has to loop by hand.

These are hypotheses until the benchmarks land. Wave 1 measures before changing.

## Rust decision gates

Adopt a Rust module only when all hold:

1. **Measured win**: >= 30% improvement on the real workload (p50 and p95), not a microbenchmark.
2. **Memory**: RSS not worse by more than 10%.
3. **Fallback**: the JS path stays and is selected automatically when the native module is absent
   or fails to load.
4. **Packaging**: prebuilt binaries for linux-x64/arm64 + macos-x64/arm64 at minimum; no Rust
   toolchain required to `npm install`; no new postinstall failure mode.
5. **Kill criterion**: if a JS fix closes the gap, do not ship Rust for that path.

Shape:

- **Sidecar binary** for batch work (recursive file walk, JSONL transcript scan). One spawn per job,
  newline-delimited JSON over stdio, easy fallback and easy crash isolation.
- **napi-rs addon** only for per-event work where IPC would erase the win (e.g. ANSI/SGR parsing per
  capture). Must ship prebuilt and optional.

## Phases

- **Phase 0 - baseline + harness** (lead): reproducible boot/capture/API benchmarks in `scripts/bench/`.
- **Phase 1 - JS quick wins** (wave 1):
  - terminal/event-loop hot path: stop blocking the loop on pane captures, cache/coalesce probes;
  - startup: lazy CLI command loading so `--version`/`--help` do not import the server graph.
- **Phase 2 - Rust POC** (wave 1): benchmark the candidates on real data, ship the winner as a
  sidecar or optional addon with fallback.
- **Phase 3 - agent completion + proactiveness** (wave 2): durable fan-out assignment
  (`codeman agent assign`), inbox wake-up for idle workers, task contract + handoff report +
  reliable done signal, exposed through the agent CLI/MCP and the dashboard.
- **Phase 4 - Rust productionization** (wave 3): only the gated winners, with prebuilt release
  artifacts and CI benchmarks.

## Wave 1 ownership

| Worker | Branch / worktree | Scope | Must not touch |
| --- | --- | --- | --- |
| W2 terminal | `perf/wave1-terminal` in `/tmp/opencode/codeman-wt/terminal` | `src/tmux-manager.ts`, `src/session.ts`, `src/session-activity.ts`, capture benchmarks | CLI entry, `package.json`, new crates |
| W3 startup | `perf/wave1-startup` in `/tmp/opencode/codeman-wt/startup` | `src/index.ts`, `src/cli.ts`, deferred imports, boot benchmark | tmux/session hot path, `package.json`, new crates |
| W4 rust-core | `perf/wave1-rust-core` in `/tmp/opencode/codeman-wt/rust-core` | `crates/`, `scripts/bench-rust.mjs`, POC integration behind a flag | existing TS hot paths (no edits without review), `package.json` |
| Lead | `perf/wave1-base` in `/tmp/opencode/codeman-wt/integration` | plan, benchmark harness, `agent assign`/fan-out, review, sequential merge | worker branches until review |

## Wave 2 - agent proactiveness (lead + first free worker)

The product gap: a lead can `post_message` and `send_prompt` one worker at a time, but there is no
first-class, durable fan-out. Implement:

1. `codeman agent assign <session...> --file <brief.md>`: post the brief to each inbox, then send a
   one-line prompt that starts the turn. Refuses unknown/ambiguous ids, reports per-target status,
   and leaves the brief in the inbox until ack.
2. MCP parity: an `assign_task` tool (or `send_prompt` fan-out) in `src/mcp-server.ts`.
3. Inbox wake-up: when a worker goes idle with unread mail and `agentCoordinationEnabled`, deliver a
   one-line nudge (opt-in per session; default follows the existing setting).
4. Skill update: tell workers to check the inbox at turn start, report a structured handoff
   (commit, tests, numbers, risks) to the lead, and ack.

## Merge protocol

- Each worker commits on its own branch, runs the targeted tests plus `npx tsc --noEmit`, and posts a
  report to the lead's inbox (files changed, tests run, before/after numbers, risks).
- Lead reviews the diff, re-runs the relevant tests, and merges sequentially into `perf/wave1-base`.
- Perf tests (`test/perf-*.test.ts`) are benchmarks, not CI gates: report numbers, do not assert on
  wall-clock in the default suite.

## Success criteria for wave 1

- Terminal: idle CPU per session and capture cost measurably lower; no status-detection regressions.
- Startup: `--version` p50 <= 800 ms (stretch 500 ms), RSS down, all CLI commands behave identically.
- Rust: measured comparison table for file walk / JSONL scan / ANSI strip + a go/no-go recommendation
  with a named first production candidate, integrated behind a flag with fallback.
- All three branches green on `tsc`, lint and their targeted tests; merged by the lead.

## Wave 2-4 execution log (2026-12-05)

### Shipped and deployed (`perf/wave1-base`, production `/root/.codeman/app`)

| Area | Result | Measurement |
| --- | --- | --- |
| Startup fast path | `--version`/`--help` parse before the server graph | p50 1868.8 -> 24.8 ms, 2149.2 -> 252.1 ms; RSS 104 -> 46 MB |
| Pane captures | async + coalesced capture loop | capture-loop block p50 3.83 -> 1.38 ms; probe CPU 3.21% -> 1.87% |
| Rust JSONL transcript | sidecar, parity-exact, auto-enabled | 2.05-2.42x; Rust RSS 3 MB on the 200 MB corpus |
| Rust file walk | sidecar, parity-exact, auto-enabled | repo 13.54x/9.45x; node_modules parity PASS |
| Agent fan-out | `codeman agent assign`, MCP `assign_task` | durable brief per inbox + one-line start |
| Push handoff | `codeman agent report`, `post --wake`, `CODEMAN_PARENT_SESSION_ID` | worker report wakes the lead without polling |
| Inbox wake | `agentInboxWake` (opt-in, ON for this instance) | idle receiver wakes on post; verified live (`wake-ok`) |
| Auto-report | `agentAutoReport` (default ON with parent) | verified live: child idle -> `[auto-report]` in parent inbox |

### Wave 4 (running)

- W2 `feat/auto-report-v2`: only report after a real completed turn; startup idle is not a turn.
- W3 `perf/ci-audit-2`: full gate on the merged base with `--hookTimeout=60000`.
- W4 `perf/wave2-hotspot`: profile the remaining request/terminal paths, fix the top one with a
  measured >=20% p50/p95 win.

### Known limitations

- `auto-report` hash state is in memory: one duplicate report after a server restart.
- OpenCode with no provider selected returns TUI chrome as its "last response"; auto-report v2
  narrows or documents this.
- The full `npm test` gate on this WSL box can exceed vitest's 10 s hook timeout under load;
  run it quiet or with `--hookTimeout=60000` and triage timeouts against `master`.

### Wave 4 results (2026-12-05)

- **Auto-report v2**: `Session.hasCompletedTurn` gates the report, so a spawned session that
  goes idle before its first prompt posts nothing. Live E2E verified (fresh child idle -> no
  mail). The opencode no-provider TUI limitation is documented, not guessed at.
- **JS search walk**: `readdirBounded` replaces stat-then-readdir with one bounded readdir and
  carries relative paths down the walk. Real 1,830-file tree: 22.64 -> 14.38 ms p50 (-36.5%),
  28.80 -> 21.10 ms p95 (-26.7%); synthetic 2,400-entry tree 44.01 -> 24.49 ms p50. The
  Rust-staged path is unchanged (spawn-dominated), so this is the no-binary fallback win.
- **CI gate on the merged base**: 798 files / 18,307 tests, 950 s. Four environmental failures
  reproduce on `master` (root EUID 0 install/docker tests, fork release-URL fixtures, missing
  generated spreadsheet assets) and one real test-mock gap (`wakeInboxForSession`) was fixed.
- **Dev-loop note**: `node_modules` on the 9p `/mnt/d` mount made the gate take hours. An ext4
  copy (`/tmp/opencode/nm/node_modules`) cut a targeted 8-file run from 95.6 s to 8.6 s and the
  full gate to ~16 min.

### Agent-loop review (wave 4 addendum)

An adversarial review of the shipped loop found and fixed seven gaps, each with a regression
test: `report`/`post --wake` refuse a self target; a newer self-post no longer masks older
teammate mail; auto-report reads the finished turn before keep-warm/inbox-wake can start the
next one (a racing idle event is re-evaluated, not dropped); a respawn resets
`hasCompletedTurn`; MCP `assign_task` `post_only` no longer requires prompt control; the
default assign prompt names a runnable `codeman agent report --to <id>`; and a server with no
session no longer tells workers to report to a lead that does not exist.

### Wave 6 results (2026-12-05)

- **CI gate green on this box**: 798 files / 18,320 tests in 866 s — 18,210 passed, 110
  skipped (32 root-only docker cases + 78 pre-existing platform/pty skips). Test-only
  fixes: root-aware install/docker guards, release URL derived from `package.json`,
  spreadsheet assets prepared inside the test, and a monotonic-clock tab-arrival test
  (this WSL2 box steps `Date.now` backwards, so the product's 2 s timer could bail).
- **Auto-report durability**: `agent-auto-report.json` (0600, tmp+rename, capped at 1000
  entries) persists the per-session response hash, so a restart no longer reposts the
  same finished turn. A failed post is persisted as attempted too.
- **Rust per-platform**: auto mode reads the ELF/Mach-O/PE header and enables the sidecar
  only for a binary built for this platform/arch; explicit `CODEMAN_RUST_CORE=1` keeps
  the old per-job fallback. The release workflow attaches `codeman-core-<platform>` for
  linux-x64/arm64, macos-x64/arm64 and win-x64, and `scripts/fetch-rust-core.mjs` stages
  the matching asset with fingerprint + SHA-256 verification (no postinstall hook).
