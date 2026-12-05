# Wave 2 — hotspots measured, and the Files search walk fix

Status: measured and implemented 2026-12-05 on `perf/wave2-hotspot`
(`/tmp/opencode/codeman-wt/hotspot`, base `545560e7`). Owner: W4.
Prior work: [`perf-rust-results.md`](perf-rust-results.md),
[`perf-rust-plan.md`](perf-rust-plan.md), [`rust-core.md`](rust-core.md).

## What changed

`GET /api/sessions/:id/files?q=…` no longer probes every folder with a
`stat()` and then reads it with `readdir()`. The bounded walk now applies the
same stall policy (one in-flight operation per path, the bulk stall cap, and
`PATH_PROBE_TIMEOUT_MS`) to a single `readdir()`, and only falls back to the
probe when the read fails, to keep the old “gone” versus “did not answer”
distinction. Search paths are carried down from the walk root instead of calling
`path.relative()` twice per entry.

Measured on the JS fallback (`CODEMAN_RUST_CORE=0`):

| `files-search` |          p50 |          p95 |   n |
| -------------- | -----------: | -----------: | --: |
| before         | **44.01 ms** | **50.14 ms** |  20 |
| after          | **24.49 ms** | **30.64 ms** |  20 |
| change         |  **−44.3 %** |  **−38.9 %** |     |

A 30-run confirmation measured 23.03 ms / 27.34 ms. On a real 1,830-file
worktree (this branch, query `rust-core`), the same walk went from 22.64 ms /
28.80 ms to 14.38 ms / 21.10 ms in 20 runs (−36.5 % / −26.7 %); a second
after-run measured 12.09 ms / 14.83 ms. With a staged Rust binary (the deployed
auto-enable path) the route stays on Rust: 10.85 ms before and 11.19 ms after,
both dominated by the per-request sidecar spawn, so the JS change does not touch
it.

## Method

`scripts/bench/hotspots.mjs` is a dependency-free Node harness. It imports the
built `dist/web/server.js`, starts a real `WebServer(0, false, true)` on an
ephemeral port (never the live server on 3000), and runs everything against an
isolated `HOME`, data dir and temp workspace. It measures wall-clock p50/p95 over
N samples, warmups excluded, with the full response body read:

| case             | request / action                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------- |
| `status`         | `GET /api/status` with the 1 s light-state cache cleared, i.e. a poll slower than the TTL    |
| `last-response`  | `GET /api/sessions/:id/last-response?context=full`, appending one transcript line per sample |
| `files-search`   | `GET /api/sessions/:id/files?q=needle&depth=10`                                              |
| `inbox-read`     | `GET /api/sessions/:id/inbox` with 20 pending messages                                       |
| `sse-fanout`     | one 64 KiB terminal chunk fanned out to 8 SSE clients                                        |
| `terminal-burst` | 30 rounds × 6 sessions × 1 KiB, two SSE clients, through the real 16–50 ms batching timers   |

Fixture: 120 folders / 2,400 files, a 4 MiB / 2,065-line Claude JSONL
transcript, 10 real `Session` instances. The transcript reader is warmed once
before measuring, then one line is appended per sample so each read is
incremental like a live turn. `--files-root <dir> --files-query <q>` swaps the
synthetic search tree for a real checkout; the default stays hermetic.

```bash
npm run build
node scripts/bench/hotspots.mjs --runs 20
node scripts/bench/hotspots.mjs --runs 20 --rust off          # JS fallback
node scripts/bench/hotspots.mjs --runs 20 --case files-search \
  --rust off --files-root . --files-query rust-core
node scripts/bench/hotspots.mjs --runs 20 --case files-search \
  --rust off --profile files-search --profile-out /tmp/files.cpuprofile
node scripts/bench/profile-top.mjs /tmp/files.cpuprofile --top 25
```

`--cpu-prof` cannot be used around the whole process here: module loading and
fixture setup account for most samples. The harness starts the V8 inspector
`Profiler` immediately before the selected case and stops it after the last
sample, so the profile is only the measured work. `profile-top.mjs` prints
self-time shares from `hitCount` and a by-script rollup.

Environment: WSL2, 20 vCPU, 15 GB, Node 22.23.5, `/tmp` (overlay) workspace,
Rust binary present but disabled for the JS comparison. p50/p95 are
nearest-rank.

## Baseline (staged Rust auto-enabled, deployed shape)

| case                             |      p50 |      p95 |     mean | response |
| -------------------------------- | -------: | -------: | -------: | -------: |
| `status`                         |  4.07 ms |  7.55 ms |  4.11 ms | 14.7 KiB |
| `last-response` (`context=full`) | 31.25 ms | 40.58 ms | 31.80 ms |  3.9 MiB |
| `files-search` (Rust)            | 10.85 ms | 13.31 ms | 11.16 ms |  0.8 KiB |
| `inbox-read`                     |  2.76 ms |  3.91 ms |  2.89 ms |  6.5 KiB |
| `sse-fanout` (8 clients)         |  1.69 ms |  4.05 ms |  2.01 ms |  512 KiB |
| `terminal-burst` (6 sessions)    | 71.38 ms | 88.03 ms | 66.46 ms |  360 KiB |

The JS fallback for the same file-search fixture was 44.01 ms / 50.14 ms.

## Top 3 hotspots

### 1. `last-response?context=full` — payload-bound, rejected

31 ms p50 for a 3.9 MiB body. In-process profile (4,486 samples):

|  self % | function          | location                    |
| ------: | ----------------- | --------------------------- |
| 15.87 % | `serialize`       | `fastify/lib/reply.js:1018` |
|  8.74 % | `write`           | native                      |
|  7.27 % | garbage collector | native                      |
|  3.12 % | `_copyActual`     | `node:buffer`               |
| 23.52 % | idle              | native                      |

This is the largest single operation, but the cost is the full-history body
itself: Fastify’s `JSON.stringify` walk, buffer copies, compression and socket
writes. A prototype that pre-serialized each message at parse time and sent a
ready string removed `serialize` from the profile but moved p50 only from
31.25 ms to 29.91 ms (~4 %), because the 3.9 MiB still had to be concatenated,
compressed, written and read. A 20 % win would require changing what
`context=full` returns (forbidden: behaviour must stay identical), HTTP caching
for unchanged transcripts (the chat view refetches on updates, so the common
request is a changed one), or a streaming/paged protocol (a contract change).
Rejected for this wave.

### 2. Files search JS walk — fixed

Baseline profile of the same 2,400-file fixture (9,849 samples, Rust off):

|  self % | function          | location                    |
| ------: | ----------------- | --------------------------- |
|  9.32 % | `stat`            | native                      |
|  8.58 % | `readdir`         | native                      |
|  7.23 % | `(program)`       | native                      |
|  5.32 % | `resolve`         | `node:path`                 |
|  5.09 % | `relative`        | `node:path`                 |
|  3.13 % | route handler     | `file-routes.ts`            |
|  2.21 % | `stat`            | `node:internal/fs/promises` |
|  1.93 % | `readdir`         | `node:internal/fs/promises` |
|  2.51 % | garbage collector | native                      |
| 39.30 % | idle              | native                      |

Every directory below the root cost a `stat()` probe **and** a `readdir()`, and
every entry cost two `path.relative()` calls (`workingDir` and `walkRoot`) plus a
`path.join()`. `probePathKind` also called `resolve()` on the path again even
when `boundedOperation` had already resolved it.

The fix keeps the stall guarantee but moves it onto the read:

- New `readdirBounded()` in `src/utils/bounded-path-probe.ts` races one
  `readdir()` against `PATH_PROBE_TIMEOUT_MS`, shares one in-flight read per
  path, and shares the existing stalled-path/cap bookkeeping with
  `probePathKind()`. On a read error it falls back to `probePathKind()` so a
  missing folder is still “absent” and an unresponsive one still “unknown”.
- `readWalkFolder()` uses it for every folder below the root. The root keeps the
  plain readdir (it was never probed).
- Search cursors carry `relativeDir` and `listedDir`, so result paths become
  `parent + sep + name` instead of two `path.relative()` calls per entry.

After (profile of the fixed walk):

|  self % | function          | location                    |
| ------: | ----------------- | --------------------------- |
| 15.71 % | `readdir`         | native                      |
|  3.41 % | `join`            | `node:path`                 |
|  3.34 % | route handler     | `file-routes.ts`            |
|  2.84 % | `readdir`         | `node:internal/fs/promises` |
|  0.92 % | `resolve`         | `node:path`                 |
|  2.34 % | garbage collector | native                      |
| 44.02 % | idle              | native                      |

`stat` fell from 11.5 % to 0.6 % (match sizes only), `relative` disappeared, and
`resolve` fell from 5.3 % to 0.9 %. The response is byte-identical; existing
tree/search path tests and the live/outside-worktree search tests pass, plus new
tests for the bounded read.

### 3. Terminal burst — designed latency, not CPU, rejected

71 ms p50 for 6 sessions × 30 rounds. 79.60 % of profile samples are idle; the
next largest entries are the GC (5.81 %), `flushSessionTerminalBatch` (1.09 %)
and the harness’s own client decode (2.30 %). The time is the deliberate 16–50 ms
coalescing window that keeps xterm.js from rendering every chunk. Shortening it
would be a behaviour change (more, smaller SSE frames) with no measured CPU
hotspot to remove. Rejected.

Other operations were small enough not to justify risk: `status` 4.1 ms,
`inbox-read` 2.8 ms, and an 8-client 64 KiB SSE fan-out 1.7 ms.

## Rejected ideas

- **Drop the per-folder probe entirely.** The fast experiment (probe removed, no
  replacement) measured 29.3 ms / 33.3 ms, but a readdir on a dead hard mount
  would start unbounded work on libuv’s shared pool. `readdirBounded` keeps the
  timeout, the in-flight deduplication, the stalled-path subtree and the bulk
  cap, so the speed comes from deleting a redundant syscall rather than the
  safety.
- **Parallel directory reads.** The walk’s breadth-first per-folder round-robin
  and its budget determine which entries and matches are returned; running
  folders concurrently would change that order and the truncation point.
- **Rust walk.** Already shipped and auto-enabled; a new crate or port needs lead
  approval. The JS fallback still matters for installs and platforms without a
  staged binary (the build stages only the host platform).
- **Skip `fs.stat()` for matched files.** `size` is part of the search response;
  removing it would change the payload.
- **Pre-serialize `last-response`.** Measured, ~4 %, rejected above.
- **Change the terminal coalescing interval.** Not a CPU hotspot; changes visible
  rendering cadence.

## Risks

- The first read of a dead folder now spends its timeout on `readdir()` instead
  of `stat()`. The same worker is held either way, the path is marked stalled at
  the same timeout, and the same “unknown is not absent” response is returned.
  The bounded-probe tests and the route dead-mount test pin this.
- The in-flight/stall registry is keyed by operation + path, so a concurrent
  `probePathKind()` and `readdirBounded()` for one path no longer share a
  promise. They still share the stalled subtree and the cap; this was already
  true for different operations.
- Search paths are built from directory entries instead of `path.relative()`.
  Names from `readdir()` cannot contain a separator; the carried prefix uses the
  platform `sep`, and the live/outside-worktree tests cover `walkRoot` differing
  from `workingDir`. The outside-worktree mode keeps absolute paths.
- The synthetic fixture is 2,400 files and the real-tree confirmation is 1,830
  files, both on `/tmp` (overlay). The win is syscall-count-sensitive, so it
  should grow with folder count, but a repository on 9p/NFS or a slower disk can
  weight the remaining `readdir` differently. Re-run with
  `--files-root <checkout>` on the target filesystem before a wider rollout; the
  default fixture stays hermetic.

## Verification

```bash
npx tsc --noEmit
npx eslint --config config/eslint.config.js src/utils/bounded-path-probe.ts src/web/routes/file-routes.ts
npx vitest run --config config/vitest.ci.config.ts \
  test/bounded-path-probe.test.ts test/routes/file-walk-bounds.test.ts \
  test/routes/file-search-mode.test.ts test/routes/file-routes-live-worktree.test.ts \
  test/routes/file-routes-outside-worktree.test.ts test/routes/file-routes.test.ts \
  --hookTimeout=60000
```

Tests added/updated:

- `test/bounded-path-probe.test.ts`: `readdirBounded` reads healthy folders with
  one call (no stat), classifies gone/not-a-directory as absent, keeps the
  soft-mount EIO as unknown, times out once and answers the path and its
  neighbours without another read, and shares one in-flight read.
- `test/routes/file-walk-bounds.test.ts`: the dead mount now costs one bounded
  read and zero stats; a folder that reads ENOENT is still silently gone rather
  than flagged incomplete. The file forces `CODEMAN_RUST_CORE=0` because its
  virtual paths cannot be walked by a real sidecar.
- Existing `file-search-mode`, live-worktree and outside-worktree suites pin the
  returned paths and truncation semantics unchanged.
