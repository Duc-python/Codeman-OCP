# OpenCode through OCP (oc-quota)

Codeman can run every local OpenCode session through [OCP](https://github.com/Ark0N/oc-quota) (`ocp`),
a proxy pool and quota control plane. The integration is opt-in and lives entirely in
Codeman's settings plus OCP's own JSON commands.

## What it does

- **One proxy per session.** A local OpenCode launch resolves a proxy KEY (`host:port`) with
  `ocp pick --json` and starts `ocp tui --proxy <key> --session <opencode-session-id>`.
  OCP resolves the credential-bearing URL from its own `0600` proxy file and runs
  `opencode --standalone`; Codeman never sees the URL. OpenCode 2.4.4's TUI has no
  `--model` flag (only `opencode run` does), so the model is chosen in OpenCode's own
  config/UI rather than passed on the TUI command line.
- **Server-created conversation id.** Before the TUI starts, Codeman asks a private
  `opencode --standalone api POST /api/session` to create the session in the same OpenCode
  DB and passes that id to `--session`. OpenCode's free tier rejects a session whose id was
  minted client-side (`ses_<codeman-id>`) with `provider.free-limit` before the first
  reply — on every proxy. A server-created id answers normally and can be resumed after a
  rotation. The deterministic `ses_<codeman-id>` remains only as a fallback when the
  pre-create call fails or when resuming a conversation from history. Either way a respawn
  (rotation, restart, crash recovery) passes the same id instead of OpenCode's shared
  "most recent session" cursor.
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

> **Free-tier scope.** The wall is not IP-scoped. Measured on 2026-12-05, with the
> same model, DB and config: a TUI session whose id was supplied with `--session`
> (`ses_<codeman-id>`) hit `provider.free-limit` on fresh proxies and on a direct
> connection, while a session created by OpenCode's own server (`POST /api/session`,
> no prompt) answered on the same proxies. `opencode run` without `--session` also
> answered; passing a client-minted `--session` made it fail. Proxy rotation still
> recovers from proxy-level `429`/transport failures and from a genuinely exhausted
> pool — it is not a workaround for a client-minted session id. OCP's state can lag
> reality, so the first real wall is reported as `limited` (6 h cooldown) and the
> pool becomes more accurate as sessions report.

## Session creation

`prepareOpenCodeLaunch()` runs before the `Session` exists. When OCP is enabled, it resolves
a proxy key and, for a **new** conversation, calls `createOpenCodeSessionId()`:

1. Resolve the `opencode` binary (`resolveOpenCodeDir()`).
2. Run `opencode --standalone api POST /api/session` with the session's working directory.
   No prompt is sent, so this does not spend a free message and does not need a proxy.
3. Store the returned `ses_…` id in `openCodeConfig.continueSession`.

The id is part of the session state, so a restart, a quota rotation and a manual
`POST /api/sessions/:id/rotate-proxy` all pass it to the TUI unchanged. If the API call
fails, Codeman falls back to the legacy deterministic id so the launch still happens (that
session can hit the free-tier wall; the log names the failed pre-create).

## Settings

All keys are in `settings.json` and on **Settings → OpenCode via OCP** (synced):

| Key                | Default    | Meaning                                                                        |
| ------------------ | ---------- | ------------------------------------------------------------------------------ |
| `ocpEnabled`       | `false`    | Install-wide switch. On = every local OpenCode launch must come from the pool. |
| `ocpBin`           | `ocp`      | Binary name or absolute path.                                                  |
| `ocpConfigDir`     | —          | Optional `OCP_CONFIG_DIR` (OCP's default is `~/.config/ocp`).                  |
| `ocpAutoRotate`    | `true`     | Rotate on a quota/transport wall.                                              |
| `ocpMaxRotations`  | `3`        | Attempts per session per 15 minutes.                                           |
| `ocpResumePrompt`  | `continue` | Sent after a rotation respawn.                                                 |
| `ocpPickTimeoutMs` | `15000`    | Timeout for one `ocp pick`.                                                    |
| `opencodeOnly`     | `false`    | Refuse every agent mode except `opencode`; `shell` stays available.            |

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
- OpenCode with the v2 `api` subcommand and `POST /api/session` (2.4.5 measured). Without
  it, sessions still launch but fall back to the client-minted id.
- Node 22+ for OCP (`process.execve` is used on Linux so `ocp tui` is replaced by OpenCode
  in the tmux pane, with no orphaned wrapper process).
- OCP itself must pass `ocp doctor`, and the pool must have at least one ready proxy
  (`ocp scan`, `ocp probe`).

## Rollback

Turn `ocpEnabled` off. The next local OpenCode launch uses the plain `opencode` launcher,
and an existing session keeps its current pane until the next respawn. The `opencode`
launcher variant remains in the registry for this purpose.
