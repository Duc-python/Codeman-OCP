# OpenCode through OCP (oc-quota)

Codeman can run every local OpenCode session through [OCP](https://github.com/Ark0N/oc-quota) (`ocp`),
a proxy pool and quota control plane. The integration is opt-in and lives entirely in
Codeman's settings plus OCP's own JSON commands.

## What it does

- **One proxy per session.** A local OpenCode launch resolves a proxy KEY (`host:port`) with
  `ocp pick --json` and starts `ocp tui --proxy <key> --session ses_<codeman-id>`.
  OCP resolves the credential-bearing URL from its own `0600` proxy file and runs
  `opencode --standalone`; Codeman never sees the URL. OpenCode 2.4.4's TUI has no
  `--model` flag (only `opencode run` does), so the model is chosen in OpenCode's own
  config/UI rather than passed on the TUI command line.
- **Deterministic conversation id.** Every OpenCode session uses `ses_<codeman-session-id>`.
  A respawn (rotation, restart, crash recovery) resumes the same conversation instead of
  OpenCode's shared "most recent session" cursor.
- **Quota rotation.** When the pane prints OpenCode's free-usage wall (`Free usage limit
  reached. Connect a provider or subscribe to OpenCode Go…`, or the 2.4.5 wording
  `You've used today's free messages…`), a `429`, or a transport/auth failure, Codeman
  reports the current proxy (`limited` or `dead`), picks another one (excluding the current
  key), respawns the pane and sends the resume prompt. The default prompt is `continue`.
  A respawn replays the old transcript, so quota detection stays off until the resume
  prompt is sent; a wall from the previous proxy cannot burn the next rotation before the
  new proxy runs a turn.
- **No silent fallback.** If OCP is enabled and cannot supply a proxy, the create/quick-start
  route answers `503 OCP_NOT_READY` with a `ocp doctor` hint. The session is not created
  direct. The same rule applies to boot recovery: a dead OpenCode pane stays dead rather
  than relaunching with a stale proxy. Remote and Docker sessions keep the plain
  `opencode` launcher because `ocp` and the proxy file are host-local.
- **Pool exhaustion is a state, not a loop.** When every proxy is cooling, the session
  shows `exhausted`, records the earliest cooldown end, and schedules one retry after it.
  Rotations are capped per session (`ocpMaxRotations` per 15 minutes).

> **Quota scope.** OpenCode may key its daily free allowance to the OpenCode
> identity/database rather than the proxy IP. Measured on 2026-12-05: a TUI
> session using the main OpenCode DB hit `You've used today's free messages` on
> three different proxies, while `ocp probe` with its own temporary DB/config
> returned `ok` on the same pool. In that setup a new proxy does not reset the
> allowance; rotation still recovers from proxy-level 429/dead failures. To get
> a fresh allowance, give each pool its own OpenCode identity/DB (which trades
> away conversation continuity unless sessions are exported/imported).

## Settings

All keys are in `settings.json` and on **Settings → OpenCode via OCP** (synced):

| Key | Default | Meaning |
| --- | --- | --- |
| `ocpEnabled` | `false` | Install-wide switch. On = every local OpenCode launch must come from the pool. |
| `ocpBin` | `ocp` | Binary name or absolute path. |
| `ocpConfigDir` | — | Optional `OCP_CONFIG_DIR` (OCP's default is `~/.config/ocp`). |
| `ocpAutoRotate` | `true` | Rotate on a quota/transport wall. |
| `ocpMaxRotations` | `3` | Attempts per session per 15 minutes. |
| `ocpResumePrompt` | `continue` | Sent after a rotation respawn. |
| `ocpPickTimeoutMs` | `15000` | Timeout for one `ocp pick`. |
| `opencodeOnly` | `false` | Refuse every agent mode except `opencode`; `shell` stays available. |

## API

- `GET /api/ocp/status` — `{ enabled, ok, pool, entries, ... }` from `ocp status --json --all`.
  Keys only, never proxy URLs. A missing binary is a normal `ok:false` answer with a hint.
- `POST /api/sessions/:id/rotate-proxy` — move one OpenCode session to the next proxy without
  waiting for a quota wall. The old proxy is not marked `limited` (a manual move is not
  evidence against it). Returns the new `openCodeProxy` state; a pool-wide cooldown answers
  `503 OCP_NOT_READY`.
- Session state carries `openCodeProxy: { key?, status, retryAt?, lastError? }`; the tab shows
  an `OCP` badge (`OCP…` while rotating, `OCP!` when exhausted/failed).

## Requirements

- OCP **1.1.0+**: `ocp pick --json`, `ocp report --json`, `ocp status --json --all`, and
  `ocp tui --proxy/--session/--`. Install with `npm i -g oc-quota@latest`.
- Node 22+ for OCP (`process.execve` is used on Linux so `ocp tui` is replaced by OpenCode
  in the tmux pane, with no orphaned wrapper process).
- OCP itself must pass `ocp doctor`, and the pool must have at least one ready proxy
  (`ocp scan`, `ocp probe`).

## Rollback

Turn `ocpEnabled` off. The next local OpenCode launch uses the plain `opencode` launcher,
and an existing session keeps its current pane until the next respawn. The `opencode`
launcher variant remains in the registry for this purpose.
