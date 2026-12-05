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

| `CODEMAN_RUST_CORE` | Result                                                                                                       |
| ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `0` or `false`      | **OFF** — explicit opt-out, no filesystem probe.                                                             |
| `1` or `true`       | **ON** — explicit opt-in. Missing or incompatible binaries still fall back per job.                          |
| unset or empty      | **AUTO** — ON only when the resolved binary exists, is executable and its header matches this platform/arch. |
| any other value     | **OFF** — a typo or inherited value cannot silently enable the sidecar.                                      |

The check is case-insensitive, so `TRUE` and `False` work. On POSIX the auto
path requires the executable bit (or an equivalent ACL through `access()`); on
Windows any regular file is treated as executable.

Auto-activation is what makes `scripts/build-rust.mjs` useful without an
environment change: after `npm run build` (or a manual script run) stages
`dist/rust/codeman-core`, the next server process uses both features. Set
`CODEMAN_RUST_CORE=0` to force the JavaScript path even with a binary present.

## Platform compatibility

The npm release is built on ubuntu-x64, so the tarball can only carry that
runner's sidecar. Auto-activation reads the first bytes of the resolved binary
and requires the ELF, Mach-O (thin or universal) or PE header to name the
running `process.platform`/`process.arch`:

| Platform      | Architecture | Release asset              | Auto-activation |
| ------------- | ------------ | -------------------------- | --------------- |
| Linux         | x64          | `codeman-core-linux-x64`   | yes             |
| Linux         | arm64        | `codeman-core-linux-arm64` | yes             |
| macOS         | arm64        | `codeman-core-macos-arm64` | yes             |
| macOS         | x64          | `codeman-core-macos-x64`   | yes             |
| Windows       | x64          | `codeman-core-win-x64`     | yes             |
| Windows       | arm64        | — (build locally)          | yes, once built |
| anything else | —            | —                          | JS fallback     |

A mismatched, truncated, empty or unrecognised header disables the auto path
with no spawn attempt, so a Linux ELF in a tarball installed on macOS/Windows
does not make every job pay a failed `spawn`. `CODEMAN_RUST_CORE=1` deliberately
bypasses the header check and keeps the old per-job spawn-failure fallback. That
also applies to wrapper scripts: a shell script in front of the sidecar has no
recognised header, so auto mode stays off; set `CODEMAN_RUST_CORE=1` for it.

Fetch the matching published asset with:

```bash
node scripts/fetch-rust-core.mjs
node scripts/fetch-rust-core.mjs --tag codeman@1.52.1
node scripts/fetch-rust-core.mjs --url ./codeman-core-linux-arm64 \
  --fingerprint-url ./codeman-core-linux-arm64.fingerprint.json
```

The default tag is `codeman@<package.json version>` in `Duc-python/Codeman-OCP`.
The script downloads the asset and its `.fingerprint.json`, verifies the
fingerprint's `sourceHash`/`binarySha256` contract and the SHA-256 of the bytes,
then writes `dist/rust/codeman-core` (`.exe` on Windows) through temp files and
renames with mode 0755. Nothing is written when verification fails. There is no
postinstall hook: `npm install` never downloads or runs a sidecar; run this
manually or from an installer.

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
`codeman-core.exe` on Windows. Release assets and workflow artifacts are named
`codeman-core-<os>-<arch>`, where `<os>` is `linux`, `macos` or `win`.

## CI artifacts and releases

`.github/workflows/rust-prebuilt.yml` builds the sidecar on native runners for
linux-x64, linux-arm64, macos-x64 and macos-arm64, runs `--check`, and uploads
`dist/rust/*` as a workflow artifact (7-day retention). It publishes nothing and
uses no release secrets. To use one, extract the matching artifact into
`dist/rust/` on the target machine; auto-activation then picks it up.

`.github/workflows/release.yml` has a `rust-core` matrix that, when Codeman
itself was published, builds the sidecar on linux-x64, linux-arm64, macos-arm64,
macos-x64 and win-x64, then uploads `codeman-core-<platform>` and its
`.fingerprint.json` to the `codeman@<version>` GitHub release with the workflow
`GITHUB_TOKEN`. No new secrets are used and the npm publish step is unchanged.
A failed sidecar build shows as its own job and never rolls back npm; rerun that
job to retry the upload (assets are clobbered).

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
  non-executable binaries, unknown/empty values, explicit opt-in job wiring,
  and the real staged binary when present.
- `test/rust-core-binary-compat.test.ts` — ELF/Mach-O/PE header fixtures for
  linux-x64, linux-arm64, macos-arm64, macos-x64 and win32-x64, truncated/unknown
  files, foreign-binary auto-off without a spawn, and the explicit override.
- `test/fetch-rust-core.test.ts` — asset naming, fingerprint validation,
  atomic 0755 staging, local `file://` and injected downloaders.
- `test/rust-core-integration.test.ts` — sidecar protocol, real-binary parity,
  and fallbacks.
- `test/rust-file-walk.test.ts` — route-level exact parity and walk fallbacks.
- `test/build-rust-script.test.ts` — source fingerprint, `--check`
  currentness/staleness, and clean skips without cargo.
