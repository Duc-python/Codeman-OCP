---
'aicodeman': patch
---

**New OCP OpenCode sessions are now created by OpenCode's own server.** A session id supplied
with `--session` is created client-side, and OpenCode's free tier rejects it with
`provider.free-limit` before the first reply on every proxy. Codeman now runs
`opencode --standalone api POST /api/session` before the TUI starts, stores the returned
`ses_…` id in `openCodeConfig.continueSession`, and resumes that id across restarts and proxy
rotations. The legacy deterministic id remains as a fallback when the pre-create call fails
or when resuming from history.
