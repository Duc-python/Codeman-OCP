# Rust core (codeman-core)

Optional Rust sidecar for two hot paths:

- **JSONL transcript parsing** in `SubagentWatcher.getTranscript()` (`scan_transcript`);
- **Files-panel search** in `src/web/routes/file-routes.ts` (`file_search`).

It is a normal executable that speaks one JSON request on stdin and one JSON
response on stdout. There is no daemon and no native addon: each job spawns the
binary, so every failure is contained and the JavaScript implementation remains
the fallback. Benchmarks and the parity design are in
[`perf-rust-results.md`](perf-rust-results.md).

## Activation

`src/utils/rust-core.ts` resolves the binary first, then decides whether the
sidecar is enabled:

| `CODEMAN_RUST_CORE` | Result                                                                  |
| ------------------- | ----------------------------------------------------------------------- |
| `0` or `false`      | **OFF** — explicit opt-out, no filesystem probe.                        |
| `1` or `true`       | **ON** — explicit opt-in. A missing binary still falls back per job.    |
| unset or empty      | **AUTO** — ON only when the resolved binary exists and is executable.   |
| any other value     | **OFF** — a typo or inherited value cannot silently enable the sidecar. |

The check is case-insensitive, so `TRUE` and `False` work. On POSIX the auto
path requires the executable bit (or an equivalent ACL through `access()`); on
Windows any regular file is treated as executable.

Auto-activation is what makes `scripts/build-rust.mjs` useful without an
environment change: after `npm run build` (or a manual script run) stages
`dist/rust/codeman-core`, the next server process uses both features. Set
`CODEMAN_RUST_CORE=0` to force the JavaScript path even with a binary present.

## Binary resolution

In order, the first existing regular file wins:

1. `CODEMAN_RUST_CORE_BIN` — authoritative override, absolute or relative to
   the current working directory (tests/ops). If set to a missing path, no
   other candidate is tried.
2. `<repo>/dist/rust/codeman-core` (`.exe` on Windows) — staged build output and
   the packaged/artifact layout.
3. `<repo>/target/release/codeman-core` — a local `cargo build --release`.
4. `<repo>/crates/codeman-core/target/release/codeman-core` — a standalone
   crate build.

Resolution is cached per `(CODEMAN_RUST_CORE_BIN, cwd)`. Stage a binary before
the server process starts; a process that already resolved a missing path keeps
using the JavaScript fallback until it restarts. Tests call
`resetRustCoreResolution()` after changing either.

## Build

```bash
node scripts/build-rust.mjs          # cargo build --release + stage in dist/rust
node scripts/build-rust.mjs --check  # exit 0 only if present, executable and current
```

`npm run build` runs the build script automatically **only when `cargo` is on
PATH** and `CODEMAN_BUILD_RUST` is not `0`/`false`. The step is deliberately
non-fatal: a missing toolchain, a compile error, or a failed copy logs a warning
and the product build continues with the JavaScript fallback. `npm install`
never runs it.

`CODEMAN_BUILD_RUST=0` skips only the build; it does not disable an already
staged binary (that is `CODEMAN_RUST_CORE=0`).

`--check` hashes the workspace inputs (`Cargo.toml`, `Cargo.lock`,
`crates/codeman-core/Cargo.toml`, and every file under
`crates/codeman-core/src`) and compares them with the fingerprint written next
to the binary. It also verifies the binary hash and executable bit, so a fresh
checkout or a copied artifact cannot pass as current from timestamps alone.
`dist/` is gitignored; nothing is committed by the build.

Platform naming: the staged file is `codeman-core` on POSIX and
`codeman-core.exe` on Windows. CI artifacts are named by platform
(`codeman-core-linux-x64`, `codeman-core-linux-arm64`,
`codeman-core-macos-x64`, `codeman-core-macos-arm64`).

## CI artifacts

`.github/workflows/rust-prebuilt.yml` builds the sidecar on native runners for
linux-x64, linux-arm64, macos-x64 and macos-arm64, runs `--check`, and uploads
`dist/rust/*` as a workflow artifact (7-day retention). It publishes nothing and
uses no release secrets. To use one, extract the matching artifact into
`dist/rust/` on the target machine; auto-activation then picks it up.

## Fallback guarantees

Every condition below returns `null` from the bridge and runs the original JS
path; the caller never sees an error from the Rust attempt:

- binary missing or not executable (auto mode simply stays off);
- spawn error / permission denied;
- non-zero exit;
- timeout (10 s for transcripts, 20 s for the file walk);
- oversized stdout (64 MB default) or malformed JSON;
- `ok:false` or a payload whose shape does not match the caller's contract.

The file walk is used only for a search inside the session workspace; an
outside worktree keeps its absolute-path JS branch, and a non-numeric `depth`
falls back rather than guessing a cap. The transcript path has one branch before
the unchanged `readFile` implementation.

## Tests

- `test/rust-core-activation.test.ts` — all activation states, missing and
  non-executable binaries, unknown/empty values, auto-activated transcript and
  walk jobs, and the real staged binary when present.
- `test/rust-core-integration.test.ts` — sidecar protocol, real-binary parity,
  and fallbacks.
- `test/rust-file-walk.test.ts` — route-level exact parity and walk fallbacks.
- `test/build-rust-script.test.ts` — source fingerprint, `--check`
  currentness/staleness, and clean skips without cargo.
