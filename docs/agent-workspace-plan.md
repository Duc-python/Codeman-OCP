# Agent workspace plan — Tasks, review/PR, Control Room

Status: proposed, 2026-12-06. Owner: lead session `w1-CODEMAN-OCP: lead`.
Research context: [`competitor-landscape.md`](competitor-landscape.md).
This is an implementation plan, not shipped behavior. Update it as the work lands.

## Goal

Make Codeman's unit of work a **task** instead of a raw session, then close the loop around it:

```
Task → worktree/branch → agent session → diff → checks → PR → review → done
```

A user should be able to start a task in one action, watch the agent work, review the diff, send
comments back, open a draft PR, see checks, and merge — without leaving Codeman. A team should be
able to watch the same task in a Control Room and answer the agent from a phone.

## Non-goals

- A native desktop app. Codeman stays web/PWA first.
- Cloud execution or token resale. Local, Docker and remote SSH remain the runners.
- A full Jira/Linear replacement. Integrate later; do not build a project-management suite first.
- Auto-merge. Agents prepare; humans decide.
- A plugin marketplace before the task model is stable.

## Principles

1. **The task owns the worktree, not the session.** A session can be replaced (respawn, new CLI,
   review agent) without losing the task.
2. **One writer per worktree.** Never let two live sessions write the same checkout; enforce it in
   the task/worktree layer, not by convention.
3. **Review is explicit.** "Done" means the diff was reviewed and the chosen checks passed, not
   "the agent said done".
4. **The terminal stays the source of truth.** Chat/diff/board views are lenses; xterm is always one
   tap away.
5. **Self-hosted and BYO.** No new cloud dependency; `gh` is optional and degrades to a copyable
   command.
6. **Restart-safe.** Task state, attention items and room messages survive a server restart.
7. **Multi-user aware.** Ownership and admin rules are designed in from day one, not bolted on.

## Task model

Add `src/tasks.ts` (pure model + persistence helpers) and a `TaskStore` used by the web server,
similar to the existing state/config helpers. Store in `state.json` under `tasks` or a separate
`tasks.json` in the data dir; prefer a separate file with atomic write + bounded history so a large
task list never bloats `state.json`.

```ts
export type TaskStatus = 'backlog' | 'working' | 'review' | 'blocked' | 'done' | 'archived';

export interface TaskCheck {
  name: string; // "test", "lint", "build"
  command: string; // exact command, no shell interpolation
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped';
  exitCode?: number;
  startedAt?: number;
  finishedAt?: number;
  outputTail?: string; // bounded, e.g. last 8 KB
}

export interface Task {
  id: string; // stable, e.g. tsk_<random>
  title: string;
  goal: string; // the prompt/acceptance criteria
  owner?: string; // multi-user owner key
  caseName: string;
  repoRoot: string;
  baseBranch: string;
  branch: string;
  worktreePath: string;
  sessionIds: string[]; // current + previous agents
  status: TaskStatus;
  prUrl?: string;
  prNumber?: number;
  checks: TaskCheck[];
  definitionOfDone?: string;
  createdAt: number;
  updatedAt: number;
  archivedAt?: number;
}
```

Notes:

- `repoRoot` and `worktreePath` are absolute, resolved paths. Reuse the same `realpath`/symlink
  guards as `src/git-worktrees.ts`; never trust a client-provided path.
- `caseName` is the existing case name; task creation goes through the same resolution as
  `worktree-routes.ts` (local-only; Docker/remote refused for git worktrees).
- `sessionIds` is ordered; the last entry is the active session. Keep history for review/usage.
- Cap `checks` history and `outputTail` so the file stays small.

### Status lifecycle

```
backlog ──start──▶ working ──turn complete──▶ review ──merge/approve──▶ done
   │                 │  ▲                      │
   │                 │  └──needs input─────────┘
   │                 └──blocked──▶ working
   └──archive──▶ archived
```

Transitions are server-driven from events, but a user can override with a PATCH:

- `session.created` for a task → `working`.
- Agent turn complete / idle after a turn → `review` (only if the task is `working`).
- `permission_prompt` / `elicitation_dialog` / blocked state → `blocked`.
- User answers / agent resumes → `working`.
- PR merged (webhook or `gh pr view`) → `done`.
- Archive requires no live session in the worktree (or explicit stop).

Do not auto-move a task from `review` to `done` just because the agent claims completion. A human
review or a merged PR is the gate.

## API sketch

All routes live under the existing auth/ownership envelope; admin rules match the git/worktree
routes.

| Method  | Path                     | Purpose                                                                |
| ------- | ------------------------ | ---------------------------------------------------------------------- |
| `GET`   | `/api/tasks`             | List tasks (filter by status/case/owner), sorted by status + updatedAt |
| `POST`  | `/api/tasks`             | Create a task; optional `start: true` creates worktree + session       |
| `GET`   | `/api/tasks/:id`         | Task detail (task, sessions, diff summary, checks, PR)                 |
| `PATCH` | `/api/tasks/:id`         | Title/goal/status/definitionOfDone; explicit user transitions          |
| `POST`  | `/api/tasks/:id/start`   | Create/attach a session in the task worktree                           |
| `POST`  | `/api/tasks/:id/stop`    | Stop the live session without archiving                                |
| `POST`  | `/api/tasks/:id/checks`  | Run configured checks in the worktree (bounded, cancellable)           |
| `POST`  | `/api/tasks/:id/review`  | Send formatted review comments to the active agent                     |
| `POST`  | `/api/tasks/:id/pr`      | Create a draft PR via `gh` (or return a copyable command)              |
| `POST`  | `/api/tasks/:id/merge`   | Explicit merge (only if checks/review gates pass)                      |
| `POST`  | `/api/tasks/:id/archive` | Remove the worktree safely; keep the task record                       |

Create request:

```json
{
  "title": "Fix checkout timeout",
  "goal": "Payments hang on slow networks. Add a 10s timeout with one retry and a regression test.",
  "caseName": "acme-web",
  "baseBranch": "main",
  "start": true,
  "cli": "claude",
  "model": "opus",
  "definitionOfDone": "pnpm test:checkout passes; no unrelated files changed"
}
```

Response includes the task, the created worktree (`branch`, `worktreePath`), the session id, and any
warning (for example `gh` not installed).

### Worktree lifecycle

- Create: `<repo>/.claude/worktrees/<slug>` on `codeman/<slug>` (or a configurable prefix), reusing
  `createCaseWorktree()` and its name/branch gates. Refuse if the branch exists or the worktree is
  dirty/locked.
- Start: `POST /api/quick-start` with `worktree: <name>` (existing path) or `POST /api/sessions`
  with `workingDir: worktreePath`; never add a new spawn path.
- Stop: stop the session; keep the worktree and branch.
- Archive: `removeCaseWorktree()` without `--force`; refuse while a live session runs inside; keep
  the task record with `archivedAt` and a link to the branch/PR.
- Cleanup is user-initiated or a scheduled GC for archived tasks older than N days with no
  uncommitted changes. Never silently delete unmerged work.

### Task preamble

When a session starts for a task, prepend a compact block to the agent's prompt (or the agent skill
context):

```
TASK tsk_abc: Fix checkout timeout
Branch: codeman/fix-checkout-timeout
Goal: ...
Definition of done: ...
Rules: work only in this worktree; run the checks before reporting done; report with
`codeman agent report <lead> "<summary>"`.
```

Keep it bounded (<2 KB) and never include secrets.

## Review → PR flow

### Diff comments

- Extend the existing Git panel/diff viewer (`GET /api/sessions/:id/git-diff`) with a review layer.
- Comments are stored per task (`comments[]` in the task or a sidecar), with `file`, `line`, `side`,
  `body`, `author`, `createdAt`, `resolved`.
- The viewer shows a comment count per file and a "Send review to agent" button.
- The prompt is focused, not generic:

```
Review comments on task tsk_abc (branch codeman/fix-checkout-timeout):
- src/checkout.ts:42 (new): This retry can duplicate the charge; use an idempotency key.
- src/checkout.test.ts:18: Add a case for a 30s timeout, not only 10s.
Fix these, run pnpm test:checkout, then report back.
```

- Do not auto-send on every comment; batch explicitly.

### Checks

- Task stores a list of checks (name + exact command). Defaults come from the repo's package.json
  scripts (`test`, `lint`, `build`) only after the user confirms; never run arbitrary commands from
  an untrusted repo without opt-in.
- Run in the task worktree with a timeout (e.g. 10 min per check), capture exit code and bounded
  output tail, stream status over SSE.
- The "ready for review" gate requires all required checks to pass; a user can override with a
  recorded reason.
- Cancellation kills the process group, not just the shell.

### PR

- Detect `gh` and auth (`gh auth status`); if missing, return the exact command to copy.
- Create a **draft** PR by default:

```
gh pr create --draft --base <baseBranch> --head <branch> \
  --title "<task title>" --body "<generated body>"
```

- Body: goal, what changed (from run summary), checks run, screenshots/artifacts, task link.
- Store `prUrl`/`prNumber`; poll `gh pr view --json state,mergeable,statusCheckRollup` on demand and
  from a webhook if configured.
- Merge is an explicit button, only when the worktree is clean and required checks pass; use the
  repo's configured merge method (`gh pr merge --squash|--merge|--rebase`). Never force.
- If `gh` is unavailable, the task can still be marked done manually with a note.

### Artifacts

- Attach screenshots/video/logs to the task/run summary. Start with a simple upload into the data
  dir (bounded size, content-type allowlist) and a reference in the task; reuse the existing
  attachment/file preview plumbing where possible.
- Show "verified by" (commands, checks, artifacts), not just "agent says done".

## Control Room

### Model

```ts
export type RoomMessageKind = 'status' | 'request' | 'result' | 'decision' | 'note';

export interface RoomMessage {
  id: string;
  roomId: string;
  from: string; // session id or 'human:<user>'
  kind: RoomMessageKind;
  text: string;
  taskId?: string;
  createdAt: number;
}

export interface Room {
  id: string;
  name: string;
  taskId?: string;
  memberSessionIds: string[];
  messages: RoomMessage[]; // bounded, e.g. last 500
  createdAt: number;
  updatedAt: number;
}
```

### API + CLI

| Method | Path                      | Purpose                                      |
| ------ | ------------------------- | -------------------------------------------- |
| `GET`  | `/api/rooms`              | List rooms the caller can see                |
| `POST` | `/api/rooms`              | Create a room (name, taskId, members)        |
| `GET`  | `/api/rooms/:id`          | Room + messages (paged)                      |
| `POST` | `/api/rooms/:id/messages` | Post a message (human or agent)              |
| `POST` | `/api/rooms/:id/assign`   | Assign a brief to one or all members         |
| `POST` | `/api/rooms/:id/export`   | Markdown export (roster + dialogue + events) |

CLI:

```
codeman room post <room> "<text>" [--kind status|request|result|decision|note]
codeman room read <room> [--since <id>] [--json]
codeman room wait <room> [--timeout 300000]   # block until a new message
```

`room wait` gives workers a blocking primitive; `room post` + `report` keep the lead's inbox as the
durable notification path.

### Digest injection

- When a session in a room starts a turn (or is prompted via `assign`), prepend a bounded digest:
  last N messages (default 20) or 4 KB, newest first, with `from`, `kind`, `text` (truncated).
- Never inject the full transcript or terminal output.
- The digest is advisory; the task goal and definition of done remain authoritative.

### UI

- Right-side panel (desktop) / bottom sheet (phone): member list with state dots, last message,
  moderator composer, "Post to all" / "Hand to one", export button.
- Reports from `codeman agent report` appear in the room if the session is a member; the lead's
  inbox still gets the wake.
- A room message can be promoted to a task (create task from message) or a decision (pinned).
- Read-only rooms for observers; guests see only shared panes/sessions (reuse the share model in
  wave 8).

## Attention feed

Codeman already has tab alerts, Approvals Inbox, phone NEEDS YOU, web push and webhook. Consolidate
rather than reinvent:

- Add a persisted `AttentionItem` store (or derive + persist read state) with:
  `id`, `kind` (`approval | question | review | failed-check | report | rate-limit | share`),
  `sessionId`, `taskId?`, `title`, `summary` (sanitized), `createdAt`, `readAt?`, `snoozedUntil?`,
  `deepLink`.
- One API: `GET /api/attention`, `POST /api/attention/:id/read`, `POST /api/attention/:id/snooze`.
- One UI panel; the phone home and the bell share the same data.
- Push payload budget: agent name, project, session/pane name, optional sanitized question ≤120
  chars; no terminal text, paths, links, emails or secrets. Permission prompts require opening the
  app.
- Deep link to the exact session/prompt/diff, not just the dashboard.
- Persist read/unread across restart; prune old items (e.g. 30 days).

## Usage chip

- Add a header chip next to plan usage: the most constrained quota, else 5h tokens, else balance.
- Popover: per provider/agent, 5h/7d/30d, fresh input / output / cache writes / cache reads / turns,
  estimated cost at published API rates (label: not subscription spend).
- Roll up per task: tokens and estimated cost for all sessions in `task.sessionIds`.
- Data sources: existing token counters/statusline, local transcripts; provider balances only with
  explicit opt-in keys, stored through the existing secret mechanism, never logged; ≤1 call/5 min.
- No transcript contents leave the machine.

## UI wireframes

**Tasks list (desktop)**

```
┌ Tasks ────────────────────────────────────────────────────────────── [New Task] ┐
│ Ready to review (2)                                                             │
│  ● Fix checkout timeout      feat/checkout-timeout   +142 −38   tests 27/27  PR │
│  ● Add address validation    feat/address-validation +61 −12   tests 18/18      │
│ Working (3)                                                                     │
│  ● Refactor auth             feat/auth-refactor      mac-mini · 12m            │
│  ● Flaky e2e sweep           feat/flaky-e2e          devbox · 3m               │
│ Done (1)                                                                        │
│  ✓ Bump SDK                  chore/bump-sdk           merged 2h ago            │
└─────────────────────────────────────────────────────────────────────────────────┘
```

**Task detail**

```
┌ Task: Fix checkout timeout ─────────────────────────────── [Open PR] [Merge] ┐
│ Goal: payments hang on slow networks; add a 10s timeout with one retry.      │
│ Branch: feat/checkout-timeout   Worktree: .claude/worktrees/checkout-timeout │
│ Agent: Claude Code · Opus 5.5 · 42k tokens · 3m 12s                          │
├───────────────────────────────┬──────────────────────────────────────────────┤
│ Conversation / terminal       │ Diff (12 files)        Checks: 27/27 passed  │
│  ✓ Read validators.ts         │  src/checkout.ts  +12 −3  [comment] [send]  │
│  ✓ Edited 2 files             │  ...                                         │
│  ⚠ Needs your input  [Answer] │  [Send review to agent]  [Create draft PR]  │
└───────────────────────────────┴──────────────────────────────────────────────┘
```

**Control Room**

```
┌ Room: checkout-fix ──────────────────────────────── [Post to all] [Hand to ▾] ┐
│ Lead: "Codex, review the timeout change. Claude, add a regression test."      │
│                                                                              │
│ Claude Code  ● working  "timeout + retry in checkout.ts; writing test"        │
│ Codex        ● blocked  "Need the PR number to review"          [Open]        │
│ Shell        ○ idle     "pnpm test:checkout passed"                          │
│                                                                              │
│ [Message…]  @mention  /commands                             [Export Markdown] │
└──────────────────────────────────────────────────────────────────────────────┘
```

**Share a session (wave 8)**

```
┌ Share session ────────────────────────────────────────────────┐
│ Mode:  (•) View only   ( ) Control                            │
│ Expires: [30 minutes ▾]   Label: [Teammate debug ▾]           │
│ Pair:   K7Q2M9  (valid 5 min, single use)     [Show QR]       │
│                                                               │
│ Connected devices:                                            │
│  • iPhone · 10.0.0.4 · view-only · 12m left      [Disconnect] │
│  • Chrome · 10.0.0.7 · control · 28m left        [Disconnect] │
│                                                               │
│ [Create share link]                              [Revoke all] │
└───────────────────────────────────────────────────────────────┘
```

## Wave 7 — "Agent workspace" (2 weeks)

Three workers + lead, each PR independently reviewable. Order: task model → review/PR → room;
attention/usage ride along.

### W7.1 Task model + worktree tasks (w2)

Deliverables:

- `src/tasks.ts` model/store + atomic persistence + tests.
- Task routes (list/create/get/patch/start/stop/archive) + real-route tests.
- Create task → worktree → session through existing paths; ownership/multi-user rules.
- Status transitions from session events; restart-safe.
- Task preamble injected into the session create.

Acceptance:

- Create/list/patch/archive through real HTTP on a temp repo.
- Worktree guards reused; no task without a valid local case; Docker/remote refused with a clear 400.
- Two live sessions cannot write the same worktree.
- Archive refuses while a session is live or the worktree is dirty; keeps the record.
- `tsc`, lint, targeted tests green; no regressions in worktree/session suites.

### W7.2 Review + PR (w3)

Deliverables:

- Diff review layer (comments, per-file counts, resolved).
- "Send review to agent" prompt builder + route.
- Checks runner (bounded, cancellable, SSE status) + task checks UI data.
- `gh` detection, draft PR create, PR status read, explicit merge (gated).
- Artifacts v1 (upload + reference in task/run summary).
- Tests with a temp git repo and `gh` mocked.

Acceptance:

- Comments round-trip to a focused prompt; no secrets.
- PR create works on a real temp repo with `gh` mocked; missing `gh` returns a copyable command.
- Checks time out/kill cleanly; output is bounded; no arbitrary command from an untrusted repo
  without opt-in.
- Merge refuses on dirty worktree, failing required checks, or unresolved comments (unless override).
- `tsc`, lint, targeted tests green.

### W7.3 Control Room v1 (w4)

Deliverables:

- Room store/API (create/list/get/post/assign/export) + persistence.
- CLI `codeman room post/read/wait`.
- Digest injection into member turns; reports also land in the room.
- Moderator UI (desktop panel, phone sheet), member state dots, export.
- Tests: post/read/wait, bounded digest, restart, wake, no duplicate reports.

Acceptance:

- An agent can `room post`, another can `room read/wait`; messages survive restart.
- `assign` to a room reaches all members with a one-line prompt; reports appear in room + lead inbox.
- Digest is bounded and never includes terminal output; no self-wake/duplicate loops.
- `tsc`, lint, targeted tests green.

### W7.4 Tasks UI + usage chip + attention feed (lead)

Deliverables:

- Tasks list/detail UI (desktop + mobile), status grouping, filters, keyboard accessibility.
- Task creation dialog (goal, case, base branch, start, checks).
- Usage chip + popover; per-task roll-up.
- AttentionItem API + persisted read state; unify bell/phone NEEDS YOU; deep links.
- Docs, i18n, screenshots, wave log.

Acceptance:

- Desktop and mobile layouts; no layout regression; keyboard accessible.
- Usage chip reads existing data; no new secret in logs; provider balance opt-in.
- Attention items survive restart; read/unread; push deep links to the item.
- Full `npm test` gate green (with the known environmental skips).

## Wave 8 — sharing, chat lens, checkpoints (later)

- Per-pane share tokens: view/control, TTL, one writer, device registry, revoke, audit log.
- QR + 6-char pairing (one-time, 5 min, 5 tries → lockout), per-device credentials.
- Push action buttons + privacy-scrubbed payload; quiet hours; per-device filters.
- Generic chat lens for all CLIs (transcript/parse, partial labels), inline Approve/Deny.
- Per-turn checkpoints: hidden Git ref + provider conversation checkpoint, restore both or refuse.
- Provider capability manifest + conformance tests.
- Browser design mode for proxied web tabs (element picker, console errors, screenshots).
- Triggers: GitHub issue/PR first, then generic signed webhook, Slack/Linear.
- Thin native shell only if push reliability demands it.

## Testing strategy

- **Unit/pure:** task status transitions, name/branch gates, digest truncation, prompt formatting,
  attention sanitization, usage math.
- **Real-route:** temp repo + real git for task create/start/archive, worktree guards, review
  comments, checks; `gh` mocked; no network.
- **Restart:** task store, attention read state, room messages, auto-report hash unchanged.
- **Security:** path traversal/symlink guards, ownership, view-only input injection (wave 8),
  share token replay/expiry (wave 8), no secrets in prompts/push/logs.
- **UI:** existing frontend test patterns; browser tests for the diff viewer where feasible.
- **Gate:** `npm test -- --hookTimeout=60000` on the combined base; targeted suites during work.

## Risks / open questions

1. **Where do tasks live?** `state.json` vs `tasks.json`. Recommendation: separate `tasks.json` with
   atomic write + backup, because tasks grow and `state.json` is already hot.
2. **One task per worktree or many sessions?** Start with one active writer per task; allow review
   agents in the same worktree only read-only (or a separate worktree) to avoid races.
3. **What is "done"?** Merge is the strongest signal, but some users do not use PRs. Default: review
   - required checks; optional merge signal. Make it configurable per task.
4. **Checks commands from the repo:** auto-detect `package.json` scripts but require confirmation.
   Never execute a command supplied by a remote/agent without a human opt-in.
5. **`gh` dependency:** degrade to a copyable command; never block the task lifecycle on GitHub.
6. **Multi-user:** tasks need owner/admin rules; shared rooms need membership. Reuse the existing
   `canAccessOwned`/`isAdmin` helpers, do not invent a second ACL.
7. **Room scope creep:** v1 is typed messages + roster + digest; no free-form chat threads, no
   agent-to-agent DMs, no presence beyond state dots.
8. **Native shell timing:** do not start until the attention feed is stable; otherwise push has
   nothing useful to deliver.

## Metrics

- Time to review (turn end → first comment/PR).
- Review coverage (% tasks reviewed before merge).
- Blocked time (median wait on a human, by CLI).
- Agent utilization (busy/total).
- Context switches per completed task.
- PR cycle time (task start → merged).
- Mobile response time (push → first action).
- Cost per task (tokens × rate).
- Handoff latency (worker report → lead sees it).

## References

- Research: [`competitor-landscape.md`](competitor-landscape.md)
- Existing worktrees: `src/git-worktrees.ts`, `src/web/routes/worktree-routes.ts`,
  `docs/architecture-invariants.md` ("Git worktrees of a case")
- Existing diff: `src/web/routes/git-status-routes.ts`, `src/git-workspace-status.ts`
- Existing inbox/report: `src/web/agent-inbox*.ts`, `src/web/agent-auto-report*.ts`
- Existing attention surfaces: `src/web/screen-blocked.ts`, `src/web/public/mobile-overview.js`,
  `src/web/public/approvals-ui.js`, `src/web/routes/push-routes.ts`
- Existing web tabs: `src/web/routes/webview-routes.ts`, `docs/web-tabs.md`

## Wave 7 — shipped

Wave 7 landed as four reviewable changes on top of the research commit. The workers built the
backends and tests; the lead built the Workspace UI and merged sequentially after `tsc`, eslint,
prettier and the targeted suites were green.

| Area           | Where                                                                                                   | What shipped                                                                                                                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Task model     | `src/tasks.ts`, `src/task-store.ts`, `src/web/routes/task-routes.ts`                                    | `backlog → working → review → done`, `blocked`, `archived`; `tasks.json` 0600 tmp+rename; create → managed worktree (`codeman/<slug>`) → session through the existing create route; one live writer per worktree; start/stop/archive with git's own dirty-tree refusal; preamble injected as the first prompt; session events drive `working`/`review`/`blocked`. |
| Review → PR    | `src/review-comments.ts`, `src/review-pr.ts`, `src/review-checks.ts`, `src/web/routes/review-routes.ts` | Line comments confined to the session workspace; bounded focused prompt sent through the mux (text + Enter) exactly once; `gh` draft PR with argv-only execution and a copyable command when `gh` is missing/unauthenticated; checks run only with explicit `confirm: true`, bounded output, per-check timeout, process-group kill and cancel.                    |
| Control Room   | `src/rooms.ts`, `src/room-store.ts`, `src/web/routes/room-routes.ts`, `src/cli-room*.ts`                | Typed room log (`status/request/result/decision/note`), roster, bounded digest, `room post/read/wait`, `assign` to one/all with one prompt line, Markdown export, report mirroring from `codeman agent report` and auto-reports.                                                                                                                                  |
| Attention feed | `src/web/attention*.ts`, `src/web/routes/attention-routes.ts`, `src/web/public/attention-ui.js`         | Persisted items (`approval`, `question`, `review`, `failed-check`, `report`, `rate-limit`, `share`, `error`) with read/snooze state, 30-day/500-item bounds, approval staleness sweep, header bell + drawer, phone Activity button, push `attentionId`/`url` deep links, `attention:item                                                                          | updated` SSE routed to the owner. |
| Workspace UI   | `src/web/public/tasks-ui.js`, `rooms-ui.js`, `src/web/public/index.html`                                | One Workspace modal with Tasks/Rooms tabs: status groups, filters, keyboard-accessible rows, task detail (goal, branch, worktree, session links, token/cost roll-up, start/stop/review/done/archive, draft PR), room list/log/roster, post, assign, export; full-screen on phones.                                                                                |
| Usage          | `src/web/public/panels-ui.js`                                                                           | The plan-usage chip opens the token panel with plan windows (Claude 5h/7d, Codex 5h/7d, Copilot monthly) above the existing 7-day chart, plus a per-session tokens/cost table.                                                                                                                                                                                    |

**Persistence added:** `tasks.json`, `attention.json`, `review-comments.json`, `review-pr-state.json`,
`rooms.json` — all under the data dir, 0600, atomic tmp+rename, best-effort load.

**Known follow-ups (Wave 8 candidates):**

- Review editor UI (per-file comment gutter, unresolved filter, send-review button) on top of the
  W7.2 API; checks progress/SSE instead of a single long POST.
- Room SSE stream (the panel currently polls every 4s while open) and task ↔ room creation from a
  room message.
- Task-level attention items (stamp `taskId` when a task session blocks or reports) and a task
  activity strip in the detail pane.
- Per-pane sharing/device pairing, push actions, chat lens, checkpoints, capability registry,
  design mode, triggers and the native shell stay deferred as planned.

## Wave 8 — shipped

Wave 8 closed the three W7 follow-ups that made the workspace feel unfinished: you can review a
diff in the app, a room updates live and can point at its task, and the bell knows which task needs
you. It shipped as four changes on top of `6d38e92f`, merged one at a time after review.

| Area                | Where                                                                                                               | What shipped                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Review editor       | `src/web/public/review-ui.js`, `git-status-ui.js`                                                                   | Inside the Git panel: a line gutter on the unified diff (old and new side), inline comment threads with resolve/delete, unresolved filter, per-file comment badges, Send review (selected or all unresolved), Draft PR with a copyable `gh` command fallback, and Run checks with `confirm: true`. Drafts and focus survive the panel's 15 s repaint; every server/user string is escaped and PR links accept only `http(s)`. |
| Task attention      | `src/web/attention.ts`, `src/web/routes/attention-routes.ts`, `src/web/routes/inbox-routes.ts`, `src/web/server.ts` | Session-driven attention items are stamped with `taskId` (push events, auto-reports, inbox reports) and deep-link to `#task=<id>`. `GET /api/attention?taskId=` scopes items **and** unread/snoozed/total to one task; an invalid id is an empty list, never a 400. A non-admin item only carries the id when the task has the same owner.                                                                                    |
| Task activity strip | `src/web/public/tasks-ui.js`, `attention-ui.js`                                                                     | The task detail shows the last five items with unread dots; opening one marks it read and jumps to its live session. New `attention:*` events refresh the strip only for the open task.                                                                                                                                                                                                                                       |
| Room SSE            | `src/web/sse-events.ts`, `src/web/routes/room-routes.ts`, `src/web/public/rooms-ui.js`                              | `room:changed` fires on create, message, assign and link with a minimal payload (`roomId`, `messageId?`, `from?`, `kind?`, `at?`) and never message text; clients re-fetch under their own ACL. The Rooms tab refreshes immediately and keeps a 30 s safety poll for a dropped stream.                                                                                                                                        |
| Room ↔ task         | `src/rooms.ts`, `src/web/routes/room-routes.ts`, `src/cli-room*.ts`                                                 | `PATCH /api/rooms/:id { taskId \| null }` links, replaces or clears a task after an owner-aware existence check; creation applies the same ACL. `codeman room link <room> <task>` / `unlink <room>`; the room header shows the linked task and an **Open task** button that switches to the Tasks pane at that task.                                                                                                          |

**Persistence:** no new files; `rooms.json` gained the already-modelled `taskId`, still 0600 and
atomic. Attention items already carried `taskId`.

**Known follow-ups (Wave 9 candidates):**

- Emit `room:changed` for mirrored reports (an agent report currently waits for the 30 s poll).
- Owner-scope the SSE bus or trim `room:changed` further before multi-user rooms are common.
- Push payloads still deep-link to `#session=`; teach the dashboard `#task=` so a phone push opens
  the task detail.
- Checks progress over SSE instead of one long POST; PR title/body editing.
- A real-browser (Playwright) test for the review gutter; the current suite is JSDOM.

## Wave 9 — shipped

Wave 9 closed the three follow-ups that made the Wave 8 surfaces feel one step behind: a task link
now survives the trip to a phone, a running check batch reports progress while it runs, and a room
sees an agent's mirrored report immediately. It shipped as three worker tracks on top of `8c4235a5`,
merged one at a time, plus one lead fix found in review.

| Area                  | Where                                                                                              | What shipped                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task deep links       | `src/web/public/constants.js`, `app.js`, `attention-ui.js`, `src/web/server.ts`                    | `#task=<id>` is parsed at boot and on `hashchange`; a session key wins when both are present; a bounded 30 s wait follows `workspaceTask:changed` so a link can arrive before the task list does; opening another tab or Home retires the pending link. Attention items open their task first and fall back to the session only when the task is gone. Push payloads carry `#task=` when the owner can see the task. |
| Push cold start       | `src/web/public/sw.js`                                                                             | The service worker used to rebuild the click URL from `sessionId` and ignore the server's `url`. It now honours the named deep link and prefixes a hash-only URL with the mount, so a cold-start phone click opens the task; `#session=` remains the fallback. Tested by running the shipped worker in `vm`.                                                                                                         |
| Review check progress | `src/review-checks.ts`, `src/web/routes/review-routes.ts`, `src/web/sse-events.ts`, `review-ui.js` | `CheckRunner.onProgress` emits cloned snapshots (batch start, each check start/finish, final) over `review:checkProgress { sessionId, run }`; the payload carries no cwd. The review panel upserts by `runId` for the active session, disables its buttons while running, re-enables on the final snapshot, and repairs a missed event by re-fetching when opened. The `POST /checks` response is unchanged.         |
| Room report SSE       | `src/rooms.ts`, `src/web/server.ts`                                                                | `RoomStore.onMirrored` broadcasts one `room:changed` per member room after a successful report mirror, with the same minimal payload as other room mutations (never text). Both the inbox route and the auto-report service emit through the one store hook; `RoomChangeEvent` lives in `rooms.ts` and the route re-exports it.                                                                                      |

**Merge log:** `eadee2be` (room reports) → `72751857` (single event type) → `109771b7` (check
progress) → `68635387` (task links) → `88e74fcc` (push cold start) → `8c4235a5…88e74fcc` on master.
The full gate ran 18,629 tests; two timing-sensitive files failed only under load (`git-fetch`,
`webview-proxy-timeout`) and passed twice in isolation, the same load pattern recorded for earlier
waves.

**Known follow-ups (Wave 10 candidates):**

- Room chat as a first-class tab on the main strip (in progress): click a room to open it full
  width, several room tabs with per-room drafts, SSE refresh, local restore.
- Persist room tab refs server-side and let them join named groups once the client model settles.
- A real-browser test for the room tab layer on phone widths.

## Wave 10 — room chat as a tab

Wave 10 changes the shape of a room, not its data: the Workspace modal is now only the room list
and creation surface, and a room's conversation opens as a first-class tab on the main strip, full
width, beside sessions and web tabs. It shipped as one client-side track on top of `6518c530`
(`6aafb30b`, merged at `4c8ca561`) plus a lead fix in review.

| Area            | Where                                                           | What shipped                                                                                                                                                                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Room tab model  | `src/web/public/room-tabs.js` (new), `index.html`, `styles.css` | `openRoomTab` / `closeRoomTab` own a per-device list (`codeman-room-tabs`, only `{id, name}`), one `#roomTabPanel` paints the active room, and `.main.room-active` hides the terminal, split, tile grid and webview layer like a web tab. A speech-bubble tab carries the name and close control; opening one closes the Workspace modal. |
| Drafts and live | `rooms-ui.js`, `room-tabs.js`                                   | Composer drafts (message, kind, assign text and target) are stashed per room in memory and restored on tab switch. `room:changed` refreshes the active panel (signature-gated, skipped while focus is inside it) and marks inactive open rooms stale; the 30 s safety poll now runs while a room tab is open even with the modal closed.  |
| Stage exits     | `app.js`, `webview-tabs.js`, `tile-grid.js`, `terminal-ui.js`   | Selecting a session, opening a web tab, opening the tile grid or showing the welcome screen leaves room mode without closing room tabs. Alt+N numbers rooms after sessions and web tabs; Enter/Space, the arrow walk, middle-click close and the grouped rail's tree semantics include room rows.                                         |
| List surface    | `src/web/public/rooms-ui.js`                                    | Workspace → Rooms shows only the searchable list (the legacy detail pane is hidden). A row opens `openRoomTab`; creating a room opens its tab. The shared `_roomDetailHtml` feeds the tab and the legacy pane, and every composer/action resolves its fields through `_roomScopeEl` instead of bare document ids.                         |
| Restore         | `src/web/public/room-tabs.js`                                   | Saved tabs are re-fetched on boot and dropped only on an explicit 404/403; a boot-time network failure keeps them for the next reload. A room deleted while open is removed on the next refresh.                                                                                                                                          |

**Tests:** new `test/room-tabs-ui.test.ts` (12 cases: list→tab, markup/escaping, persistence,
drafts, SSE/stale, close fallback, 404 drop, network-failure keep, restore, wiring) and extended
`test/rooms-ui.test.ts`; 23 targeted in the two files and 187 across the tab/room/preview suites.
Browser suites are excluded from the CI gate and Playwright Chromium is not installed here.

**Known follow-ups (Wave 11 candidates):**

- A `#room=<id>` deep link, so a room can be linked from a task or an external note.
- Server-persisted room refs and named-group placement, once the client tab model settles.
- Unread count on the room tab (currently a stale dot) and restoring the active room across reload.
