---
'aicodeman': patch
---

**OCP rotation now resumes reliably after an OpenCode respawn.** OpenCode 2.4.5 changed the
free-tier wall to `You've used today's free messages…`, which is now detected alongside the
old wording. A respawn replays the previous transcript, so quota detection stays off until
the resume prompt is sent, and the readiness check waits for the composer's bottom edge
(`╹`) rather than a `┃` bar that also appears in the replayed history. Detections use a
stable `kind:phrase` key, so repaints no longer burn the rotation budget; each new proxy's
wall can schedule the next budget-limited rotation, and the resume prompt is actually
submitted (`continue` appears in the OpenCode session).
