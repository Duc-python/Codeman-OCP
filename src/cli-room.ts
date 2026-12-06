/**
 * @fileoverview `codeman room …` — the Control Room verbs a human or an agent
 * calls from a shell: `post`, `read`, `wait`, `link`, `unlink`.
 *
 * Like `codeman agent`, this is a thin HTTP client; the room store and its
 * persistence live on the server, so nothing here reads `rooms.json` directly.
 * The context resolver is deliberately looser than the agent guard: a person at
 * the machine may run `codeman room read` outside a managed session, so
 * `CODEMAN_MUX` is not required and the URL falls back to the local default.
 * Inside a Codeman pane the inherited `CODEMAN_API_URL` and
 * `CODEMAN_SESSION_ID` make `post` a member post and every call authenticated
 * with the same credentials as `codeman agent`.
 *
 * Exit codes for `wait`: 0 when a message arrived, 1 on timeout (the Control
 * Room contract in `docs/agent-workspace-plan.md`; the agent wait verbs use 2,
 * but a room waiter's caller is usually a shell loop, not an agent turn).
 *
 * @module cli-room
 */

import { readCodemanEnvFile, credentialsFrom } from './codeman-credentials.js';
import {
  EXIT,
  describeFailure,
  describeRequestError,
  httpRequest,
  parsePositiveInt,
  terminalSafeText,
  type AgentContext,
  type AgentDeps,
  type RequestOptions,
} from './cli-agent.js';
import { ROOM_MESSAGE_KINDS, ROOM_ID_PREFIX_LENGTH, type RoomMessageKind } from './rooms.js';
import { GLYPH, palette } from './cli-style.js';

/** Room row as `GET /api/v1/rooms` returns it. */
interface RoomRow {
  id: string;
  name: string;
  taskId?: string;
  memberSessionIds: string[];
  messageCount?: number;
  lastMessageAt?: number | null;
}

interface RoomMessageRow {
  id: string;
  roomId: string;
  from: string;
  kind: RoomMessageKind;
  text: string;
  createdAt: number;
}

/**
 * `RequestOptions['method']` is GET/POST/DELETE; PATCH is a room-link-only verb
 * and `httpRequest` passes any method through. Widening the shared union would
 * touch the agent CLI for one route, so the cast stays local to this client.
 */
const PATCH_METHOD = 'PATCH' as unknown as RequestOptions['method'];

/**
 * Resolve the API context for room verbs. Inside a session the inherited env is
 * authoritative; outside one, the local server on `CODEMAN_PORT` (default 3000)
 * is the sensible default and `CODEMAN_SESSION_ID` may be absent (the message is
 * then from `human:<user>`).
 */
export function resolveRoomContext(
  env: NodeJS.ProcessEnv = process.env,
  envFile: () => Record<string, string> = readCodemanEnvFile
): AgentContext {
  const apiUrl = env.CODEMAN_API_URL?.trim() || `http://127.0.0.1:${env.CODEMAN_PORT?.trim() || '3000'}`;
  const selfId = env.CODEMAN_SESSION_ID?.trim() ?? '';
  const parentId = env.CODEMAN_PARENT_SESSION_ID?.trim();
  const credentials = credentialsFrom(env, envFile());
  return {
    apiUrl,
    selfId,
    ...(parentId ? { parentId } : {}),
    auth: credentials.password ? credentials : undefined,
  };
}

/** One argument, like `agent post`: joining shell-split words would hide a newline. */
export function roomPostTextFromArgs(words: readonly string[]): { text: string } | { error: string } {
  if (words.length === 1) return { text: words[0] };
  return {
    error: `refusing: the message must be ONE argument, got ${words.length} — quote it (\`room post <room> "…"\`)`,
  };
}

/**
 * Turn the id or exact name a human typed into a room id. Exact id wins, then a
 * unique prefix of at least 8 characters, then an exact case-insensitive name.
 * An ambiguous value refuses rather than picking one.
 */
export async function resolveRoomId(
  deps: AgentDeps,
  target: string
): Promise<{ id: string; room?: RoomRow } | { error: string; code: number }> {
  const value = target.trim();
  if (!value) return { error: 'refusing: empty room id', code: EXIT.refused };
  const res = await deps.request(deps.ctx, { method: 'GET', path: '/api/v1/rooms' });
  if (!res.json?.success) return { error: describeFailure(res), code: EXIT.error };
  const rooms = ((res.json.data as { rooms?: RoomRow[] } | undefined)?.rooms ?? []).filter(
    (room) => typeof room?.id === 'string'
  );

  let matches = rooms.filter((room) => room.id === value);
  if (matches.length === 0 && value.length >= ROOM_ID_PREFIX_LENGTH) {
    matches = rooms.filter((room) => room.id.startsWith(value));
  }
  if (matches.length === 0) {
    const byName = rooms.filter((room) => room.name.toLowerCase() === value.toLowerCase());
    if (byName.length === 1) return { id: byName[0].id, room: byName[0] };
    if (byName.length > 1) {
      return {
        error: `room name "${value}" is ambiguous: ${byName.map((room) => room.id.slice(0, 8)).join(', ')}`,
        code: EXIT.error,
      };
    }
  }
  if (matches.length === 1) return { id: matches[0].id, room: matches[0] };
  if (matches.length > 1) {
    return {
      error: `"${value}" is ambiguous: ${matches.map((room) => `${room.id.slice(0, 8)} (${room.name})`).join(', ')}`,
      code: EXIT.error,
    };
  }
  return { error: `no room "${value}" (pass the id or its exact name)`, code: EXIT.error };
}

export interface RoomPostOptions {
  room: string;
  text: string;
  kind?: string;
}

/** `room post` — store one typed message. Does not type into any pane. */
export async function roomPost(deps: AgentDeps, options: RoomPostOptions): Promise<number> {
  if (options.text.trim().length === 0) return fail(deps, 'refusing: empty message', EXIT.refused);
  const kind = (options.kind ?? 'note') as RoomMessageKind;
  if (!ROOM_MESSAGE_KINDS.includes(kind)) {
    return fail(deps, `refusing: --kind must be one of ${ROOM_MESSAGE_KINDS.join(', ')}`, EXIT.refused);
  }
  const resolved = await resolveRoomId(deps, options.room);
  if ('error' in resolved) return fail(deps, resolved.error, resolved.code);
  const res = await deps.request(deps.ctx, {
    method: 'POST',
    path: `/api/v1/rooms/${encodeURIComponent(resolved.id)}/messages`,
    body: { text: options.text, kind },
  });
  if (!res.json?.success) return fail(deps, describeFailure(res));
  const data = res.json.data as { message?: RoomMessageRow; pending?: number } | undefined;
  if (deps.json) {
    emitJson(deps, data ?? {});
  } else {
    deps.io.out(
      palette.ok(
        `${GLYPH.ok} posted ${data?.message?.id.slice(0, 8) ?? '?'} to ${
          resolved.room?.name ?? resolved.id.slice(0, 8)
        } (${kind}, ${data?.pending ?? '?'} message(s))`
      )
    );
  }
  return 0;
}

export interface RoomReadOptions {
  room: string;
  since?: string;
  limit?: number;
}

/** `room read` — print messages (optionally after an id). Reading changes nothing. */
export async function roomRead(deps: AgentDeps, options: RoomReadOptions): Promise<number> {
  const resolved = await resolveRoomId(deps, options.room);
  if ('error' in resolved) return fail(deps, resolved.error, resolved.code);
  const res = await deps.request(deps.ctx, {
    method: 'GET',
    path: `/api/v1/rooms/${encodeURIComponent(resolved.id)}/messages`,
    query: { since: options.since, limit: options.limit },
  });
  if (!res.json?.success) return fail(deps, describeFailure(res));
  const data = res.json.data as
    | { messages?: RoomMessageRow[]; total?: number; hasMore?: boolean; lastId?: string | null }
    | undefined;
  if (deps.json) {
    emitJson(deps, data ?? {});
    return 0;
  }
  const messages = data?.messages ?? [];
  const now = Date.now();
  for (const message of messages) {
    const sender = message.from.startsWith('human:') ? message.from : message.from.slice(0, 8);
    deps.io.out(
      palette.muted(`── ${message.id.slice(0, 8)} ${message.kind} from ${sender}, ${age(message.createdAt, now)} ago`)
    );
    deps.io.out(terminalSafeText(message.text));
  }
  if (messages.length === 0) {
    deps.io.err(palette.muted(data?.hasMore ? '(no messages after that id)' : '(no messages)'));
  } else {
    deps.io.err(
      palette.muted(`${messages.length} message(s), ${data?.total ?? '?'} in the room. Nothing is removed by reading.`)
    );
  }
  return 0;
}

export interface RoomWaitOptions {
  room: string;
  timeoutMs: number;
}

/**
 * `room wait` — block until a new message is posted. Exit 0 with the message(s),
 * 1 on timeout or a wait cut short (a restart). The server captures the baseline
 * when the request arrives, so a message posted while the CLI resolves the room
 * id is still seen.
 */
export async function roomWait(deps: AgentDeps, options: RoomWaitOptions): Promise<number> {
  const resolved = await resolveRoomId(deps, options.room);
  if ('error' in resolved) return fail(deps, resolved.error, resolved.code);
  const res = await deps.request(deps.ctx, {
    method: 'GET',
    path: `/api/v1/rooms/${encodeURIComponent(resolved.id)}/messages`,
    query: { wait: options.timeoutMs },
    timeoutMs: options.timeoutMs + 10_000,
  });
  if (!res.json?.success) return fail(deps, describeFailure(res));
  const data = res.json.data as
    | {
        messages?: RoomMessageRow[];
        total?: number;
        wait?: { timedOut?: boolean; aborted?: boolean; timeoutMs?: number };
      }
    | undefined;
  const messages = data?.messages ?? [];
  if (deps.json) emitJson(deps, data ?? {});
  if (messages.length > 0) {
    if (!deps.json) {
      const now = Date.now();
      for (const message of messages) {
        const sender = message.from.startsWith('human:') ? message.from : message.from.slice(0, 8);
        deps.io.out(
          palette.muted(
            `── ${message.id.slice(0, 8)} ${message.kind} from ${sender}, ${age(message.createdAt, now)} ago`
          )
        );
        deps.io.out(terminalSafeText(message.text));
      }
    }
    return 0;
  }
  if (!deps.json) {
    const why = data?.wait?.aborted ? 'the wait ended early (server restart?)' : 'no new message; wait timed out';
    deps.io.err(palette.muted(`(${why})`));
  }
  return 1;
}

export interface RoomLinkOptions {
  room: string;
  taskId: string;
}

/**
 * `room link` — bind the room to a workspace Task. The server validates that the
 * task exists and belongs to a user who can see the room; the CLI never reads
 * the task store. Re-linking replaces the previous task.
 */
export async function roomLink(deps: AgentDeps, options: RoomLinkOptions): Promise<number> {
  const taskId = options.taskId.trim();
  if (!taskId) return fail(deps, 'refusing: empty task id', EXIT.refused);
  const resolved = await resolveRoomId(deps, options.room);
  if ('error' in resolved) return fail(deps, resolved.error, resolved.code);
  const res = await deps.request(deps.ctx, {
    method: PATCH_METHOD,
    path: `/api/v1/rooms/${encodeURIComponent(resolved.id)}`,
    body: { taskId },
  });
  if (!res.json?.success) return fail(deps, describeFailure(res));
  const data = res.json.data as { id?: string; name?: string; taskId?: string } | undefined;
  if (deps.json) {
    emitJson(deps, data ?? {});
  } else {
    deps.io.out(
      palette.ok(
        `${GLYPH.ok} linked ${data?.name ?? resolved.room?.name ?? resolved.id.slice(0, 8)} to task ${data?.taskId ?? taskId}`
      )
    );
  }
  return 0;
}

/**
 * `room unlink` — clear the room's task link. Idempotent: clearing an unlinked
 * room is a successful no-op.
 */
export async function roomUnlink(deps: AgentDeps, options: { room: string }): Promise<number> {
  const resolved = await resolveRoomId(deps, options.room);
  if ('error' in resolved) return fail(deps, resolved.error, resolved.code);
  const res = await deps.request(deps.ctx, {
    method: PATCH_METHOD,
    path: `/api/v1/rooms/${encodeURIComponent(resolved.id)}`,
    body: { taskId: null },
  });
  if (!res.json?.success) return fail(deps, describeFailure(res));
  const data = res.json.data as { id?: string; name?: string; taskId?: string } | undefined;
  if (deps.json) {
    emitJson(deps, data ?? {});
  } else {
    deps.io.out(
      palette.ok(`${GLYPH.ok} unlinked ${data?.name ?? resolved.room?.name ?? resolved.id.slice(0, 8)} from its task`)
    );
  }
  return 0;
}

function age(createdAt: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - createdAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

function emitJson(deps: AgentDeps, data: unknown): void {
  deps.io.out(JSON.stringify(data, null, 2));
}

function fail(deps: AgentDeps, message: string, code: number = EXIT.error): number {
  if (deps.json) deps.io.out(JSON.stringify({ success: false, error: message }));
  else deps.io.err(palette.err(`${GLYPH.fail} ${message}`));
  return code;
}

export { fail, EXIT };

/** Run a room verb with the live transport and turn its exit code into the process exit. */
export async function runRoom(json: boolean, verb: (deps: AgentDeps) => Promise<number>): Promise<void> {
  let deps: AgentDeps;
  try {
    deps = {
      ctx: resolveRoomContext(),
      request: httpRequest,
      io: { out: (line) => console.log(line), err: (line) => console.error(line) },
      json,
    };
  } catch (err) {
    console.error(palette.err(`${GLYPH.fail} ${describeRequestError(err)}`));
    process.exitCode = EXIT.error;
    return;
  }
  try {
    process.exitCode = await verb(deps);
  } catch (err) {
    console.error(palette.err(`${GLYPH.fail} ${describeRequestError(err)}`));
    process.exitCode = EXIT.error;
  }
}

/** Re-exported so the command module can parse `--limit`/`--timeout` consistently. */
export { parsePositiveInt, type AgentDeps };
