# Codeman competitor landscape — agent workspaces, review flow, remote/mobile

Status: research complete, 2026-12-06. Owner: lead session `w1-CODEMAN-OCP: lead`.
Scope: products that run multiple coding-agent CLIs side by side, plus the terminal/remote/mobile
tools whose UX Codeman should learn from. Claims are vendor claims unless marked "measured" or
"Codeman today"; pricing and feature names change, so re-check before quoting publicly.

Inputs: three worker research reports (OSS workspaces, commercial ADEs/cloud, remote/mobile;
2026-12-06, kept outside the repo), official product pages/docs, and code inspection of Codeman
1.52.1. The implementation plan that follows from this research is in
[`agent-workspace-plan.md`](agent-workspace-plan.md).

## TL;DR

- **Codeman is already ahead on the hard, durable things**: self-hosted execution, tmux persistence,
  one web UI for 12 CLIs, mobile input handling (zero-lag, IME, composer, keyboard accessory bar),
  QR auth, autonomy (respawn, orchestrator, cron), Docker/SSH isolation, multi-user, and an
  agent-to-agent inbox with `assign`/`report` plus an agent skill.
- **The biggest gap is the unit of work.** Competitors organize around a _task/workspace_: one goal,
  one git worktree/branch, one agent, one terminal, one diff, one PR, one status. Codeman has
  worktrees and sessions, but no task object that binds them. Every downstream feature (board,
  review, PR, handoff, cost-per-task) needs that object.
- **The second gap is review closure.** Codeman can show `git status` and a read-only `git diff`;
  it cannot comment inline, send review feedback to the agent, create a PR, watch checks, or merge.
  T3 Code, Conductor, Vibe Kanban and Orca make this the centre of their UI.
- **The third gap is the room.** Codeman's transport (`assign`, `report`, inbox, orchestrator) is
  ahead of most OSS tools, but there is no human-facing room where all agents' latest status and
  messages are visible together. MXterm's Control Room, bb's `thread spawn/wait` and Orca's
  coordinator agents show simpler, more legible models.
- **Do not chase native desktop or cloud execution.** Codeman's moat is self-hosted + web/mobile +
  any CLI. Close the workspace/review/room gaps, keep the PWA, and add a thin native shell only if
  push reliability proves to be the blocker.

## Codeman strengths to protect

These should not be traded away while copying competitors:

1. **tmux-backed persistence.** Competitors' server-owned processes can lose effects on restart
   (T3 explicitly retires them); Codeman reattaches to the exact pane.
2. **Self-hosted, BYO subscription, no account.** T3/MXterm/Orca/Paseo all emphasize bring-your-own;
   Codeman already does it with no cloud dependency.
3. **Mobile web input.** Zero-lag local echo, iOS native input, Android keyCode-229 recovery, IME,
   prompt composer, keyboard accessory bar, safe-area/fold handling. This is better than most
   native clients for agent supervision.
4. **Autonomy.** Respawn controller, auto-resume on limits, circuit breaker, health score,
   orchestrator with verification gates, cron, auto-compact/clear. Competitors have pieces; few have
   all of it.
5. **Agent-to-agent transport.** `assign` fan-out, `report` with wake, durable inbox, MCP, agent
   skill, parent/child sessions, subagent visualization. Most OSS tools only have "spawn a worker".
6. **Isolation breadth.** Local, Docker case, remote SSH, multi-user, Cloudflare/Tailscale access.
7. **Attention surfaces.** Tab alerts, Approvals Inbox, phone NEEDS YOU, web push, Discord bridge,
   webhook. The pieces exist; they need consolidation, not reinvention.
8. **Performance work.** Startup fast path, async captures, Rust sidecars, JS search walk. Keep the
   Rust policy: auto-enable only on a matching binary, silent JS fallback, `CODEMAN_RUST_CORE=0`
   kill switch.

## Method

- Official product pages, docs, pricing pages and independent reviews fetched on 2026-12-06.
- Three parallel worker reports: OSS workspaces, commercial ADEs/cloud, remote/mobile.
- Codeman baseline: README 1.52.1 plus code inspection of `src/web/routes` (`worktree-routes.ts`,
  `git-status-routes.ts`, `webview-routes.ts`, `push-routes.ts`, `webhook-routes.ts`) and the agent
  inbox/report modules.
- A feature is "yes" only when the vendor documents it; "partial" means it exists but is not the
  centre of the workflow or is limited (for example a diff viewer without comments/merge).

## The landscape

### Core agent workspaces

| Product                           | Type / price                                     | Platforms                              | How agents run                            | One-line positioning                                                                                          |
| --------------------------------- | ------------------------------------------------ | -------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **Codeman**                       | Open source, self-hosted                         | Web + PWA, TUI                         | tmux PTY, local/Docker/SSH                | Self-hosted control surface for many agent CLIs, with autonomy and mobile-first UX                            |
| **MXterm Pro**                    | Proprietary, freemium ($39 launch, then $8.9/mo) | macOS/Windows/Linux, iOS/Android/Watch | Native panes + SSH, local                 | Terminal + SSH/SFTP + 28 agents + Control Room + Token Meter + remote control                                 |
| **Orca**                          | Open source (MIT), free; enterprise              | macOS/Windows/Linux, iOS/Android       | Local PTYs, worktrees, remote servers/VMs | "Agent IDE": split panes for agents/terminal/browser/diffs, Bots from Slack/Linear/GitHub, 27 agents          |
| **Paseo**                         | Open source (Apache 2.0), free; Hub paid         | macOS/Windows/Linux, iOS/Android/Web   | Daemon + E2EE relay, local/remote         | Privacy-first ADE with full-parity native mobile, 40+ agents, plugins, schedules, Hub triggers                |
| **T3 Code**                       | Open source (MIT), free                          | macOS/Windows/Linux, iOS/Android/Web   | Local/remote threads, branch per thread   | Minimal, fast control plane: threads, diff review, one-click commit/push/PR                                   |
| **bb** (Terragon Labs)            | Free, self-hostable                              | macOS/Windows/Linux, mobile            | Local/remote threads, worktrees           | "The IDE that builds itself": programmable workspace, 500+ plugins, plan/build/review via `thread spawn/wait` |
| **Conductor**                     | Free (macOS)                                     | macOS                                  | Local isolated workspaces                 | Polished parallel-agent app: each task gets workspace/branch/terminal/diff/review/PR                          |
| **Vibe Kanban**                   | Open source, free (sunsetting, community)        | Web/desktop                            | Local agents + worktrees                  | Kanban + issue tracker for agents, inline review, built-in browser QA                                         |
| **Sculptor** (Imbue)              | Free preview                                     | macOS Apple Silicon, Linux             | One container per agent                   | Safe parallel containers + Pairing Mode to test agent work in your local repo                                 |
| **Nimbalyst** (Crystal successor) | Free/OSS-ish                                     | Desktop (Electron)                     | Local agents + worktrees                  | AI-native multi-editor workspace (code, docs, sheets, diagrams) with agents streaming edits                   |

### OSS terminal-first references

| Product          | Shape                                        | What it proves                                                                                     |
| ---------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Claude Squad** | Go TUI, tmux + worktree per task             | Fast keyboard deck: session list, preview/diff tabs, `s` commit+push, profile per agent            |
| **Uzi**          | Go CLI, worktree + dev server per agent      | Fan-out `prompt --agents claude:3,codex:2`, per-agent port ranges, checkpoint/rebase merge         |
| **Agent Deck**   | Go/Bubble Tea + tmux, web UI, Docker sandbox | Status dots (working/waiting/done), attach/detach, groups, fork, cost/quota dashboard, phone fleet |
| **Zellij**       | Multiplexer + built-in web client            | Read-only tokens, revocation cascade, HTTPS-by-default, bookmarkable session URLs, mobile PWA      |
| **Happy**        | CLI + E2EE relay + native mobile             | QR one-time public key, encrypted history, offline catch-up, tap-to-answer                         |

### Commercial / cloud task platforms

| Product                                       | Execution                                          | What it proves                                                                                        |
| --------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Cursor Cloud Agents** (Grok Build branding) | Cloud VMs, iOS/PWA, Slack/Teams/Jira/Linear/GitHub | Artifacts + remote desktop proof, environment Builds/snapshots, multiplayer with per-sender approvals |
| **OpenAI Codex**                              | Local CLI/IDE + cloud VMs, ChatGPT app             | Auto PR review with findings, parallel agents, one identity across surfaces                           |
| **Google Jules**                              | Google cloud VM, web only                          | Plan approval → diff approval → PR, GitHub label assignment, explicit concurrency tiers               |
| **Devin**                                     | Cloud VMs or local, Slack/Teams                    | Recorded browser proof, Devin Review + one-click fix, bot templates, scheduled triggers               |
| **Factory**                                   | Local CLI + managed "Droid Computers"              | Missions for multi-phase work, typed API, human approval checkpoints, enterprise governance           |

### Remote / mobile terminals

| Product         | What it proves                                                                                |
| --------------- | --------------------------------------------------------------------------------------------- |
| **MXterm**      | Per-pane/tab share, view-only/control, expiry, 6-char pairing, device revoke, Tailscale-first |
| **MTerm**       | Agent-focused mobile input: prompt composer, saved prompts, workspace presets, ⌘K, CJK IME    |
| **Blink Shell** | Mosh roaming/local echo, keyboard depth, "put it down, pick it up"                            |
| **Termius**     | Cross-platform polish, E2E vault sync, one-writer multiplayer, team vaults                    |
| **Warp**        | Same run on web/mobile/terminal/IDE; mobile is for steering/verification, not a full shell    |
| **Tabby**       | Self-hosted web client, remembers tabs, process-completion notifications, encrypted secrets   |
| **Wave**        | Local-first layouts/dashboards, remote file browser/editor beside the terminal                |

## Feature matrix — agent workflow

Legend: **Y** = first-class, **P** = partial/limited, **—** = not documented.

| Capability                     | Codeman                     | MXterm           | Orca                       | Paseo                   | T3                | bb                     | Conductor     | Vibe Kanban      | Sculptor           |
| ------------------------------ | --------------------------- | ---------------- | -------------------------- | ----------------------- | ----------------- | ---------------------- | ------------- | ---------------- | ------------------ |
| Multi-CLI breadth              | Y (12)                      | Y (28)           | Y (27+)                    | Y (40+)                 | Y (6)             | Y (40+)                | Y (6)         | Y (8+)           | P (2)              |
| Persistent sessions            | Y (tmux)                    | Y (native)       | Y                          | Y (daemon)              | Y (threads)       | Y (threads)            | Y (workspace) | Y                | Y (container)      |
| Worktree per task              | P (worktree modal)          | Y                | Y                          | Y                       | Y (branch/thread) | Y                      | Y             | Y                | P (containers)     |
| Task/workspace object          | —                           | P (panes)        | Y (workspaces)             | Y (status-grouped list) | Y (threads)       | Y (threads)            | Y             | Y (issues/cards) | P (sessions)       |
| Kanban / issue board           | —                           | —                | P (tasks/bots)             | P (status groups)       | —                 | —                      | —             | Y                | —                  |
| Inline diff review + comments  | P (read-only diff)          | —                | Y                          | Y                       | Y                 | Y                      | Y             | Y                | Y                  |
| One-click commit/push/PR       | —                           | —                | Y                          | Y                       | Y                 | Y                      | Y             | Y                | —                  |
| Checks / CI status in UI       | —                           | —                | Y                          | Y                       | Y                 | P                      | Y             | Y                | P                  |
| Multi-agent room / coordinator | P (inbox + assign)          | Y (Control Room) | Y (coordinator)            | Y (orchestration)       | Y (subagents)     | Y (`spawn/wait`)       | P (parallel)  | P (cards)        | P (parallel)       |
| Shared context / handoff       | P (report)                  | P (room)         | Y                          | Y                       | Y                 | Y (threads)            | Y (workspace) | Y (issue)        | Y (saved sessions) |
| Browser / design mode          | P (web tabs)                | —                | Y (Chromium + design mode) | —                       | —                 | Y (browser automation) | —             | Y (QA browser)   | —                  |
| Container isolation            | Y (Docker case)             | —                | P (remote)                 | P (remote)              | —                 | P (remote)             | —             | —                | Y (per agent)      |
| Usage / token meter            | P (per session + plan)      | Y (quota-first)  | Y (accounts + limits)      | P                       | —                 | —                      | —             | —                | —                  |
| Schedules / triggers           | Y (cron) + outbound webhook | —                | Y (Bots + automations)     | Y (Hub)                 | —                 | Y                      | —             | P (issue status) | —                  |
| Plugin / extension API         | P (MCP, web tabs)           | —                | Y (plugins)                | Y (819 plugins, SDK)    | P (fork)          | Y (500+ plugins)       | P (API)       | —                | —                  |
| Self-hosted / private          | Y                           | Y (local app)    | Y                          | Y                       | Y                 | Y                      | Y             | Y                | Y                  |
| Native mobile                  | — (PWA)                     | Y                | Y (companion)              | Y (full parity)         | Y                 | Y                      | —             | P (web)          | —                  |
| Session sharing with expiry    | —                           | Y                | —                          | —                       | —                 | —                      | —             | —                | —                  |

## Feature matrix — remote, mobile, operations

| Capability                               | Codeman                              | MXterm                    | Orca           | Paseo                  | T3         | bb         | MTerm/Termius class |
| ---------------------------------------- | ------------------------------------ | ------------------------- | -------------- | ---------------------- | ---------- | ---------- | ------------------- |
| Pair by QR / short code                  | Y (login)                            | Y (share/pair)            | Y              | Y                      | Y          | Y          | Y                   |
| Share one pane/tab, view-only or control | —                                    | Y (+ expiry)              | —              | P (session)            | P (thread) | P (thread) | —                   |
| Remote machines / SSH hosts              | Y (remote SSH cases)                 | Y (SSH/SFTP)              | Y              | Y (daemon/relay)       | Y          | Y          | Y                   |
| Reconnect / roaming                      | Y (tmux)                             | Y                         | Y              | Y                      | Y          | Y          | Y                   |
| Push notifications                       | P (web push)                         | P (designed, not shipped) | Y              | Y                      | Y          | Y          | Y                   |
| Mobile input quality                     | Y (zero-lag, IME, composer)          | Y                         | Y              | Y                      | Y          | Y          | Y                   |
| SFTP / file browser                      | P (file viewer)                      | Y                         | Y              | Y                      | P          | Y          | Y                   |
| Multi-host/session overview              | Y (tabs/tiles)                       | Y                         | Y              | Y (machines)           | Y          | Y          | Y                   |
| Local model support                      | Y (experimental)                     | —                         | —              | —                      | —          | —          | —                   |
| Multi-user / teams                       | Y                                    | P                         | P (enterprise) | P (Hub)                | —          | P          | P                   |
| Audit/security posture                   | Y (QR single-use, tunnel, multiuser) | Y (local, pairing)        | P              | Y (E2EE, no telemetry) | P          | P          | P                   |

## Deep dives

### MXterm Pro — the terminal/remote-control benchmark

MXterm is the closest product to Codeman's "many agents in terminals" core, but native and
commercial. Its differentiators are not the terminal; they are the three panels around it:

1. **Control Room** — a shared room for the panes running agents. The human is the moderator: post
   to all agents or hand a task to one, @mention, pick a coordinator, see live member state
   (working/blocked/done), and defer a queued prompt until you stop typing. One-click Markdown
   export of roster + dialogue + system events. Worktree isolation is a checkbox, and each pane gets
   `<repo>/.worktrees/swarm-<slug>` on a `swarm/<adj>-<noun>` branch.
2. **Token Meter** — one titlebar figure: the most constrained quota across visible providers,
   else tokens used in the last 5 hours, else the lowest USD balance. Popover: per provider, 24h
   sparkline, 7-day breakdown (fresh input, output, cache writes, cache reads, turns), 30-day chart.
   Counts come from local transcripts (Claude Code, Codex, Gemini CLI, omp) with no key; provider
   balances are opt-in per provider, keys in Keychain/Credential Manager, ≤1 call/5 min. Cost is
   labelled "published API rates", not subscription spend.
3. **Remote Control** — share a pane, a tab, or a whole computer. View-only or control, with an
   expiry (minutes/hours, up to 7 days on Pro). 6-character one-time code (5 min, 5 tries) or QR.
   The pane shows who is attached; one device can be disconnected without stopping the share.
   Tailscale-first binding; LAN access off by default and plain HTTP when enabled; browser fallback
   with a key bar. Push notifications are designed but **not shipped** as of the fetched pages.

**Steal:** the quota-first meter, the share contract (scope, mode, timer, one writer, revoke), the
Control Room's moderator box, and the notification privacy budget. Do not copy the native-only
constraint or the per-device license model.

### Orca — the agent IDE benchmark

Orca is the broadest OSS "agent IDE". Its layout is the message: split panes for agent chat,
terminal, browser, diff and editor, with a workspace per task/worktree. Standouts:

- **Bots** triggered from Slack, Linear, GitHub, Gmail, Google Calendar, Sentry, Vercel, Notion,
  webhooks; the bot runs on your own Claude/Codex subscription and acts back through MCP. Mobile
  app shows what needs you and lets you answer in one tap.
- **Design Mode** — click any element in the embedded Chromium, copy its HTML/styles/selector, paste
  into the agent's prompt.
- **Mobile emulator + Computer Use** — run an iOS Simulator/Android emulator beside the agent; when
  there is no CLI/API, the agent can drive desktop apps and external browsers.
- **Usage & Accounts** — Claude/Codex/Grok limits and reset times, switch accounts without logout.
- **Automations** — schedule prompts per repo (nightly deps, weekly triage, flaky-test sweeps).
- **Plugins, CLI, coordinator agents, inline diff comments.**

**Steal:** the task/workspace sidebar with statuses, inline diff comments that send back to the
agent, the usage/accounts popover, Design Mode, and the "only hear about what needs you" mobile
notification card. Skip the desktop-only Electron shell and the breadth race.

### Paseo — the privacy + mobile-parity benchmark

Paseo is a daemon + native clients (desktop, iOS, Android, web) with full feature parity on mobile,
E2EE relay, no telemetry, 40+ agents, worktrees, orchestration, code review/PR, schedules, plugins
(819), and Hub triggers from GitHub/Linear/Slack/Discord/webhooks. Its workspace list is grouped by
state — **Ready to review / Working / Done** — with diff stats (`+1.9k −684`), host badges and
"passed" test counts. The message box supports `@files` and `/commands`; the files/changes panel
sits beside the conversation. Skills encode `/paseo-handoff`, `/paseo-advisor`, `/paseo-committee`.

**Steal:** the status-grouped workspace list, diff-stat chips, the host badge on every workspace,
the handoff/advisor/committee skill patterns, and the "native mobile is a client, not a WebView"
discipline. Paseo proves a single maintainer can ship full parity; Codeman can get most of it with
a PWA + thin shell.

### T3 Code — the review/PR benchmark

T3 is deliberately small: a thread is an agent run on its own branch; the UI is a timeline of tool
calls and messages, with a diff panel. When the work is good, **one button commits, pushes and opens
a PR** with a generated title/body/changelog; it supports draft, stacked and amended PRs, and uses
your existing GitHub auth. Remote VMs connect without Tailscale. 90k+ stars, 500k devs, MIT.
Architecture notes: event-sourced orchestrator, provider capability adapters, hidden Git refs for
checkpoints so snapshots never add commits to the user's branch.

**Steal:** the one-button PR flow, the branch-per-thread default, the "diff review before push"
gate, and hidden-ref checkpoints. This is the highest-leverage missing piece in Codeman.

### bb (Terragon Labs) — the programmable-workspace benchmark

bb's pitch is "the IDE that builds itself": local/remote threads, worktrees, warm worktrees,
multi-folder projects, 500+ plugins, browser automation, mobile app. Its orchestration is a CLI
primitive: `bb thread spawn --parent-self --provider ... --prompt ...` then `bb thread wait`, which
lets one agent plan, another implement, another review. The UI shows a thread tree with provider
labels, tool calls, diffs and "needs attention" states. Terragon Labs is the company; `terragonlabs.com`
302-redirects to `getbb.app`.

**Steal:** the `spawn/wait` contract (Codeman's `assign/report` is close, but a blocking wait and a
structured result would make orchestration scripts trivial), warm worktrees, and the plugin model
as a later differentiator.

### Conductor — the focus benchmark

Conductor is macOS-only and narrow: each task gets an isolated workspace, branch, files, terminal,
diff and review path; when done, review the diff, open a PR, merge, archive. It supports Claude
Code, Codex, Cursor, OpenCode, Muse Code and Antigravity, with a diff viewer, checks and an API.
No mobile, no cloud, no plugin marketplace.

**Steal:** the task lifecycle is the product. Codeman should make "New Task" create the worktree,
branch, session and review path in one action, then archive the workspace when the PR merges.

### Vibe Kanban — the board benchmark

Vibe Kanban puts agents behind a kanban board and an issue tracker: break work into issues and
sub-issues, start an agent on a card, review the diff with inline comments, QA in a built-in browser,
and let PR status update the card. It is sunsetting but community-maintained; the UX patterns
remain the reference.

**Steal:** the board columns, sub-issues, auto-status from agent/PR events, and the built-in QA
browser. Do not copy the heavy project-management surface before the task model exists.

### Sculptor — the isolation/pairing benchmark

Sculptor runs each agent in its own container, then **Pairing Mode** syncs an agent's work into your
local repo (both ways) so you can test it in your IDE. It saves every session with plans, chats,
tool calls and code changes; merging flags conflicts and can hand them back to the agent.

**Steal:** Pairing Mode (a middle ground between "agent works in a container" and "agent edits my
checkout"), saved session context, and conflict handoff. Codeman's Docker cases are close; the
missing piece is the live two-way sync and the review/merge step.

### Nimbalyst (Crystal) — the multi-editor benchmark

Crystal was deprecated in Feb 2026 and replaced by Nimbalyst: an AI-native workspace with code,
Markdown, spreadsheet, diagram and visual-doc editors, agents streaming edits into open editors,
worktree isolation, local-first files. It is a reminder that "agent workspace" can mean more than
code.

**Steal:** agents streaming edits into an open editor, and a multi-format workspace. Low priority
for Codeman's developer focus.

### Claude Squad / Uzi / Agent Deck — the keyboard deck

These TUI/CLI tools are the terminal-first crowd's answer to parallel agents:

- **Claude Squad**: tmux + worktree per task; session list, preview/diff tabs; `s` commit+push,
  `c` pause, `r` resume; profiles per agent; `--autoyes` auto-accept.
- **Uzi**: `uzi prompt --agents claude:3,codex:2 "..."` fan-out; each worktree gets a dev server and
  a port range; `uzi ls -w` shows agent, model, status, diff stats, dev-server address; checkpoint/
  rebase merge.
- **Agent Deck**: status dots (working/waiting/done), attach/detach, search, groups, fork, archive,
  Docker sandbox, cost/quota dashboard, web UI, phone fleet/conductor.

**Steal:** a dense keyboard "deck" view over the same session model (status dots, attach/detach,
search, groups, fork, auto-accept, profiles), plus per-agent dev servers/ports. Do not replace the
web UI; add the deck as an alternate view.

### Cloud task platforms — what to borrow, what not to copy

Cursor Cloud Agents, OpenAI Codex, Google Jules, Devin and Factory normalize the **task → sandbox →
diff → PR** flow, with artifacts (screenshots, video, logs), plan approval, auto PR review and
per-sender approvals. They are the benchmark for review proof and multiplayer, not for execution:
they are cloud-first, account-gated and usage-priced. Codeman should borrow:

- **Artifacts as proof** — attach screenshots/video/logs/exact commands to the run summary.
- **Plan approval before edits** — Codeman's orchestrator already pauses for plan approval; surface
  it as a first-class review step for any task.
- **Auto PR review** — an optional review agent that comments on the diff before a human sees it.
- **Environment snapshots** — warm Docker images/deps (Cursor "Builds", Factory "Droid Computers").
- **Per-sender approvals/billing** in multi-user mode — useful once Codeman has shared rooms.

Do not copy cloud-only execution, opaque plan quotas, or vendor-locked models.

### Remote/mobile — the sharing and pairing bar

- **MXterm** is the only reviewed product doing per-pane + timer + view/control + device revoke.
- **Zellij** has the best OSS sharing primitives: built-in web server off by default, hashed login
  tokens, read-only tokens, HTTPS off loopback, revocation cascade, bookmarkable session URLs, and a
  complete mobile PWA (pane/tab pickers, on-screen keys, single-pane fullscreen, touch scroll).
- **Happy** has the best pairing/relay model for agents: QR containing a one-time public key, E2E
  encrypted relay, encrypted history, offline catch-up, native mobile, tap-to-answer, self-hosting.
- **MTerm/Blink/Termius** compete on input, sync and reconnect, not sharing. MTerm's prompt composer,
  saved prompts, workspace presets, ⌘K and CJK IME are directly relevant to Codeman's phone UI.
- **Termius** proves one-writer multiplayer and E2E vault sync; it also shows the backlash against
  forced accounts and paywalled sync.
- **Warp** frames mobile as steering/verification of a run, not a full shell. That is the right
  framing for Codeman's phone experience.

**Steal:** per-pane share tokens with mode/expiry/revoke, a real device registry with QR + short-code
pairing, privacy-scrubbed actionable push, a mobile "needs me" inbox, reconnect as a visible state,
and a key bar/pane picker. Do not turn Codeman into a generic SSH/SFTP client.

## Cross-cutting patterns

1. **Task/workspace is the unit, not the terminal tab.** Conductor, Cursor, Jules, Devin, Factory,
   Paseo, Orca, T3, bb and Vibe Kanban all wrap work as a task with its own branch/env, diff and PR.
   MXterm is the exception (terminal-first) and even it adds worktree-per-agent.
2. **Isolation spectrum:** worktree → container → cloud VM → persistent managed computer. Codeman's
   local/Docker/SSH sits across the first three; the missing abstraction is the task that owns the
   isolation choice.
3. **Coordination splits into three models:** synchronous room with a roster (MXterm), asynchronous
   inbox/mail (Codeman today), agent-spawns-agent thread trees (bb) or bot handoffs (Devin).
   Codeman can own the hybrid: durable inbox + a room view + typed task ids.
4. **Review is the new bottleneck.** Everyone ships PR creation; the differentiators are inline
   comments that reach the agent, artifacts/video proof, conflict hand-back, and auto-review.
5. **Cost UX is moving from tokens to quotas.** MXterm's "most constrained quota" single number is
   the most usable design; Codex/Jules hide cost in plans/tasks; Cursor/Devin use credits.
6. **Mobile is status + approve, not a full IDE.** The best phone UX is a queue of things that need
   you, with one-tap actions and a terminal fallback.
7. **Sharing is getting scoped and expiring.** Per-pane, view/control, timer, revoke is the security
   high-water mark. Codeman's whole-tunnel model is coarser.
8. **Extensibility is table stakes, but sequencing matters.** Paseo/Orca/bb can afford plugin
   marketplaces; Codeman should stabilize the task/review model first, then expose a small plugin
   manifest.
9. **Reconnect is a product promise.** Mosh (Blink), offline catch-up (Happy), ping/timeout +
   bookmarkable URLs (Zellij), detach/reattach (tmux). Show "catching up", not a dead socket.
10. **Artifacts beat assertions.** Screenshots, video, logs and exact commands are how Cursor/Devin
    make "done" believable. Codeman has run summaries and transcripts; attach the proof.

## What not to copy

- **Token resale or forced cloud execution.** T3/MXterm/Orca/Paseo all let you bring your own
  subscription; Codeman should stay BYO and self-hosted. Cloud is an optional runner, not the
  product.
- **Forced login/telemetry.** Paseo's "no telemetry, no forced login" is the right benchmark.
- **Desktop-only.** Conductor (macOS) and Sculptor (Mac/Linux) limit their reach; Codeman's web +
  mobile is an advantage. Do not build a native desktop app.
- **A plugin marketplace before the core task model.** Paseo/Orca/bb can afford it; Codeman cannot
  stabilize a plugin API while the workspace object is still moving. Start with MCP + a small
  local plugin manifest later.
- **A full project-management suite.** Vibe Kanban's issue tracker is useful, but Codeman should
  integrate with GitHub/Linear rather than replace them.
- **Auto-merge.** Review and merge must stay explicit; agents can prepare, humans decide.
- **A second notification system.** Extend tab alerts/Approvals Inbox/phone NEEDS YOU/push into one
  attention feed; do not add another channel.

## Recommendations

The detailed plan is in [`agent-workspace-plan.md`](agent-workspace-plan.md). In priority order:

1. **Task/workspace object** — bind goal, worktree, branch, session, diff, checks, PR and status.
2. **Review → PR loop** — inline comments that reach the agent, draft PR, checks, explicit merge.
3. **Control Room** — a human-moderated room over the existing inbox/assign/report transport.
4. **Attention feed consolidation** — one persisted queue with deep links and safe push payloads.
5. **Quota-first usage chip** — the decision users actually make: which agent can I run now?
6. **Scoped sharing + device pairing** — per-pane view/control with expiry and revoke.
7. **Chat lens + artifacts** — readable agent turns on a phone, proof attached to the run.
8. **Checkpoints, capability registry, design mode, triggers, native shell** — later.

## Sources

Worker research inputs (2026-12-06; not committed — this page is the synthesized record):

- OSS workspaces — Orca, Paseo, T3 Code, Vibe Kanban, Crystal/Nimbalyst, Claude Squad, Uzi,
  Agent Deck.
- Commercial ADEs/cloud — MXterm, Conductor, bb/Terragon, Sculptor, Cursor Cloud Agents, OpenAI
  Codex, Google Jules, Devin, Factory.
- Remote/mobile — MXterm, MTerm, Blink, Termius, Warp, Tabby, Wave, Zellij, tmux, Happy.

Official:

- MXterm: https://mxterm.net/ · Control Room https://mxterm.net/features/war-room · Token Meter
  https://mxterm.net/features/token-meter · Remote Control
  https://mxterm.net/features/remote-control · Pricing https://mxterm.net/pricing
- Orca: https://orca.dev/ · https://github.com/stablyai/orca
- Paseo: https://paseo.sh/ · https://github.com/getpaseo/paseo
- T3 Code: https://t3.codes/ · https://github.com/pingdotgg/t3code
- bb / Terragon Labs: https://www.terragonlabs.com/ · https://github.com/get-bb/bb
- Conductor: https://conductor.build/ · https://docs.conductor.build/
- Vibe Kanban: https://vibekanban.com/ · https://github.com/BloopAI/vibe-kanban
- Sculptor: https://imbue.com/sculptor/
- Crystal/Nimbalyst: https://github.com/stravu/crystal · https://nimbalyst.com/
- Claude Squad: https://github.com/smtg-ai/claude-squad
- Uzi: https://github.com/devflowinc/uzi
- Agent Deck: https://github.com/asheshgoplani/agent-deck
- Cursor Cloud Agents: https://cursor.com/docs/cloud-agent
- OpenAI Codex: https://openai.com/codex/
- Google Jules: https://jules.google/
- Devin: https://devin.ai/
- Factory: https://factory.ai/
- MTerm: https://mterm.app/en/
- Blink: https://blink.sh/
- Termius: https://termius.com/
- Warp: https://www.warp.dev/
- Tabby: https://github.com/Eugeny/tabby
- Wave: https://www.waveterm.dev/
- Zellij: https://zellij.dev/ · https://zellij.dev/documentation/web-client.html
- Happy: https://happy.engineering/

Reviews/context:

- Termdex MXterm review: https://termdex.dev/tools/mxterm
- Termdex Orca review: https://termdex.dev/tools/orca
- Termdex Paseo review: https://termdex.dev/tools/paseo
- Termdex T3 Code review: https://termdex.dev/tools/t3-code
- Termdex workspace list: https://termdex.dev/best/ai-coding-agent-workspace

Codeman:

- README.md (features, mobile, worktrees, git panel, agent inbox)
- src/web/routes/worktree-routes.ts, git-status-routes.ts, webview-routes.ts, push-routes.ts,
  webhook-routes.ts
- src/web/agent-auto-report.ts, src/web/agent-inbox\*.ts, src/web/mobile-overview.js,
  src/web/public/chat-view.js
- docs/architecture-invariants.md (worktrees, git panel, web tabs)
