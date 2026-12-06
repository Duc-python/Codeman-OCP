/**
 * @fileoverview Control Room model and in-memory store.
 *
 * A room is the durable, human-moderated counterpart to the agent inbox: typed
 * messages (`status | request | result | decision | note`), a fixed roster of
 * sessions, a bounded log, and a digest an assignment can carry into a worker's
 * inbox. It is deliberately NOT a chat app: there is no unread state per human,
 * no typing indicator, and no free-form delivery into a pane. `room post` stores;
 * `room assign` is the only verb that types, and it types one prompt line.
 *
 * Invariants (each pinned in `test/rooms.test.ts`):
 * - **Bounded.** A room keeps the newest `MAX_ROOM_MESSAGES` messages; a post to a
 *   full room drops the oldest and reports how many went. A message is at most
 *   `MAX_ROOM_MESSAGE_BYTES` UTF-8 bytes, and a store holds at most `MAX_ROOMS`
 *   rooms. Unlike the inbox, a room is a log, so keeping the newest is the point.
 * - **Read is lossless and cheap.** Messages are returned as copies; `since` is
 *   an id, not an index, so a caller can advance through a bounded log.
 * - **The digest is bounded and sanitized.** Newest first, at most
 *   `ROOM_DIGEST_MAX_MESSAGES` messages and `ROOM_DIGEST_MAX_BYTES` UTF-8 bytes,
 *   one line per message. It never carries terminal output; the caller supplies
 *   the messages.
 * - **No IO and no `Session` import.** `room-store.ts` hooks `onChange` for the
 *   durable snapshot; routes validate membership against live sessions.
 *
 * @module rooms
 */

import { randomUUID } from 'node:crypto';

// ─── Bounds ──────────────────────────────────────────────────────────────────

/** Messages a room keeps. Older messages are dropped when this is exceeded. */
export const MAX_ROOM_MESSAGES = 500;
/** UTF-8 bytes in one room message. A bigger payload belongs in the workspace; post its path. */
export const MAX_ROOM_MESSAGE_BYTES = 16_384;
/** Rooms one store holds before creation is refused. */
export const MAX_ROOMS = 200;
/** Members one room holds. */
export const MAX_ROOM_MEMBERS = 100;
/** Characters in a room name. */
export const MAX_ROOM_NAME_LENGTH = 120;
/** Characters in a linked task id. Matches the workspace Task store's id-ish bound. */
export const MAX_ROOM_TASK_ID_LENGTH = 100;
/** Assignment text is a prompt line, so it is much smaller than a message. */
export const ROOM_ASSIGNMENT_MAX_BYTES = 2_048;
/** Newest messages a digest considers. */
export const ROOM_DIGEST_MAX_MESSAGES = 20;
/** UTF-8 bytes a digest may occupy. */
export const ROOM_DIGEST_MAX_BYTES = 4_096;
/** Characters one message contributes to a digest before it is elided. */
export const ROOM_DIGEST_MESSAGE_CHARS = 400;
/** Shortest room-id prefix the CLI resolves; matches the session-id convention. */
export const ROOM_ID_PREFIX_LENGTH = 8;

/** The five kinds a message may have. */
export const ROOM_MESSAGE_KINDS = ['status', 'request', 'result', 'decision', 'note'] as const;
export type RoomMessageKind = (typeof ROOM_MESSAGE_KINDS)[number];

// ─── Types ───────────────────────────────────────────────────────────────────

export interface Room {
  id: string;
  name: string;
  taskId?: string;
  memberSessionIds: string[];
  /** Multi-user owner; absent in single-user mode (and for legacy rooms). */
  owner?: string;
  createdAt: number;
  updatedAt: number;
}

export interface RoomMessage {
  id: string;
  roomId: string;
  /** A session id, or `human:<username>` for a message typed by a person. */
  from: string;
  kind: RoomMessageKind;
  text: string;
  taskId?: string;
  createdAt: number;
}

/**
 * The minimal room-change payload the SSE bus carries. The route module keeps a
 * structurally identical copy; this one lets the store expose a mirror hook
 * without importing the web layer. It never contains message text.
 */
export interface RoomChangeEvent {
  roomId: string;
  messageId?: string;
  from?: string;
  kind?: RoomMessageKind;
  at?: number;
}

/** A room plus its (bounded) log, as `GET /api/rooms/:id` returns it. */
export interface RoomWithMessages extends Room {
  messages: RoomMessage[];
}

/** A room without its log, for list responses. */
export interface RoomSummary extends Room {
  messageCount: number;
  lastMessageAt: number | null;
}

/** What the route reports for one roster entry. */
export interface RoomMemberState {
  id: string;
  name?: string;
  mode?: string;
  status?: string;
  /** False when the id is no longer a live session (durable rooms outlive sessions). */
  alive: boolean;
}

export interface CreateRoomInput {
  name: string;
  taskId?: string;
  memberSessionIds?: readonly string[];
  owner?: string;
}

export type CreateRoomResult =
  | { ok: true; room: Room }
  | { ok: false; reason: 'empty-name' | 'name-too-long' | 'too-many-members' | 'room-limit' };

export interface PostRoomMessageInput {
  from: string;
  kind: RoomMessageKind;
  text: string;
  taskId?: string;
}

export type PostRoomMessageResult =
  | { ok: true; message: RoomMessage; dropped: number }
  | { ok: false; reason: 'not-found' | 'empty' | 'too-large' | 'invalid-kind' | 'invalid-from' };

export type SetRoomTaskResult = { ok: true; room: Room } | { ok: false; reason: 'not-found' | 'task-too-long' };

/** A page of room messages. `hasMore` means older messages exist before the page. */
export interface RoomMessagePage {
  messages: RoomMessage[];
  total: number;
  hasMore: boolean;
}

export interface RoomWaitOptions {
  /** Wait for messages after this id. Omitted: start from the room's newest message. */
  afterId?: string;
  timeoutMs: number;
  abortSignal?: AbortSignal;
}

export interface RoomWaitResult {
  messages: RoomMessage[];
  timedOut: boolean;
  immediate: boolean;
  aborted: boolean;
  waitedMs: number;
  timeoutMs: number;
}

/** On-disk shape. `version` lets a later format refuse an older file instead of misreading it. */
export interface RoomSnapshot {
  version: 1;
  rooms: Array<Room & { messages: RoomMessage[] }>;
}

// ─── Store ───────────────────────────────────────────────────────────────────

type StoredRoom = Room & { messages: RoomMessage[] };

interface RoomWaiter {
  baseline: string | null;
  startedAt: number;
  timeoutMs: number;
  timer: NodeJS.Timeout;
  onAbort?: () => void;
  signal?: AbortSignal;
  resolve: (result: RoomWaitResult) => void;
}

export class RoomStore {
  private readonly rooms = new Map<string, StoredRoom>();
  private readonly waiters = new Map<string, Set<RoomWaiter>>();

  /** Any mutation (create, post, report mirror, link). `room-store.ts` hooks this. */
  onChange: (() => void) | undefined;

  /**
   * A report was successfully mirrored into one room. The server binds this to
   * the SSE bus; it fires once per successful `post`, never for a rejected or
   * empty report, and the payload never contains the report text.
   */
  onMirrored: ((change: RoomChangeEvent) => void) | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  create(input: CreateRoomInput): CreateRoomResult {
    const name = input.name.trim();
    if (name.length === 0) return { ok: false, reason: 'empty-name' };
    if (name.length > MAX_ROOM_NAME_LENGTH) return { ok: false, reason: 'name-too-long' };
    if (this.rooms.size >= MAX_ROOMS) return { ok: false, reason: 'room-limit' };
    const members = dedupe(input.memberSessionIds ?? []);
    if (members.length > MAX_ROOM_MEMBERS) return { ok: false, reason: 'too-many-members' };

    const at = this.now();
    const taskId = input.taskId?.trim();
    const room: StoredRoom = {
      id: randomUUID(),
      name,
      ...(taskId ? { taskId } : {}),
      memberSessionIds: members,
      ...(input.owner ? { owner: input.owner } : {}),
      createdAt: at,
      updatedAt: at,
      messages: [],
    };
    this.rooms.set(room.id, room);
    this.onChange?.();
    return { ok: true, room: viewRoom(room) };
  }

  /**
   * Link the room to a workspace Task, or clear the link with `null`. A room
   * carries at most one task (re-linking replaces it); the route validates that
   * the task exists and is accessible before calling this. Linking is activity,
   * so the room moves up in the list, but it is not a message: the log is
   * unchanged.
   */
  setTaskId(roomId: string, taskId: string | null): SetRoomTaskResult {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, reason: 'not-found' };
    const value = taskId?.trim() ?? '';
    if (value.length > MAX_ROOM_TASK_ID_LENGTH) return { ok: false, reason: 'task-too-long' };
    if ((room.taskId ?? '') !== value) {
      if (value) room.taskId = value;
      else delete room.taskId;
      room.updatedAt = this.now();
      this.onChange?.();
    }
    return { ok: true, room: viewRoom(room) };
  }

  /** Every room, newest activity first. The route applies owner scoping. */
  list(): RoomSummary[] {
    return [...this.rooms.values()]
      .map((room) => ({
        ...viewRoom(room),
        messageCount: room.messages.length,
        lastMessageAt: room.messages.length > 0 ? room.messages[room.messages.length - 1].createdAt : null,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.createdAt - b.createdAt);
  }

  /** One room with a copy of its log, or undefined when the id is unknown. */
  get(roomId: string): RoomWithMessages | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;
    return { ...viewRoom(room), messages: room.messages.map(copyMessage) };
  }

  hasMessage(roomId: string, messageId: string): boolean {
    return this.rooms.get(roomId)?.messages.some((m) => m.id === messageId) ?? false;
  }

  lastMessageId(roomId: string): string | undefined {
    const messages = this.rooms.get(roomId)?.messages;
    return messages && messages.length > 0 ? messages[messages.length - 1].id : undefined;
  }

  /**
   * Messages after `sinceId` (oldest first), capped to the FIRST `limit`. An
   * unknown/absent `sinceId` returns from the start: a client that lost its
   * place gets the log again rather than silently nothing. `hasMore` reports
   * older messages before the returned page.
   */
  messagesAfter(roomId: string, sinceId?: string, limit?: number): RoomMessagePage {
    const room = this.rooms.get(roomId);
    if (!room) return { messages: [], total: 0, hasMore: false };
    let start = 0;
    if (sinceId) {
      const index = room.messages.findIndex((m) => m.id === sinceId);
      if (index >= 0) start = index + 1;
    }
    const slice = room.messages.slice(start);
    const page = limit && limit > 0 ? slice.slice(0, limit) : slice;
    return {
      messages: page.map(copyMessage),
      total: room.messages.length,
      hasMore: start > 0,
    };
  }

  post(roomId: string, input: PostRoomMessageInput): PostRoomMessageResult {
    const room = this.rooms.get(roomId);
    if (!room) return { ok: false, reason: 'not-found' };
    if (!input.from || input.from.length > 100) return { ok: false, reason: 'invalid-from' };
    if (!isRoomMessageKind(input.kind)) return { ok: false, reason: 'invalid-kind' };
    if (input.text.trim().length === 0) return { ok: false, reason: 'empty' };
    if (Buffer.byteLength(input.text, 'utf8') > MAX_ROOM_MESSAGE_BYTES) {
      return { ok: false, reason: 'too-large' };
    }

    const taskId = input.taskId?.trim();
    const message: RoomMessage = {
      id: randomUUID(),
      roomId,
      from: input.from,
      kind: input.kind,
      text: input.text,
      ...(taskId ? { taskId } : {}),
      createdAt: this.now(),
    };
    room.messages.push(message);
    let dropped = 0;
    while (room.messages.length > MAX_ROOM_MESSAGES) {
      room.messages.shift();
      dropped++;
    }
    room.updatedAt = message.createdAt;
    this.onChange?.();
    this.notifyWaiters(roomId);
    return { ok: true, message: copyMessage(message), dropped };
  }

  /**
   * Mirror an agent report into every room the reporting session belongs to.
   * This is the report path's one hook: `codeman agent report` and the auto-report
   * service call it after the lead's inbox write, so a room member's result lands
   * in the room in addition to the inbox. A non-member reports nowhere.
   */
  mirrorReport(fromSessionId: string, text: string): number {
    if (!fromSessionId || text.trim().length === 0) return 0;
    let mirrored = 0;
    for (const room of this.rooms.values()) {
      if (!room.memberSessionIds.includes(fromSessionId)) continue;
      const result = this.post(room.id, {
        from: fromSessionId,
        kind: 'result',
        text,
        ...(room.taskId ? { taskId: room.taskId } : {}),
      });
      if (!result.ok) continue;
      mirrored++;
      this.onMirrored?.({
        roomId: room.id,
        messageId: result.message.id,
        from: result.message.from,
        kind: 'result',
        at: result.message.createdAt,
      });
    }
    return mirrored;
  }

  /**
   * Block until a message is posted after `afterId` (or after the newest message
   * when it is omitted), or until the timeout/abort. The route checks the room
   * first; an unknown room answers undefined rather than parking forever.
   */
  waitForMessages(roomId: string, options: RoomWaitOptions): Promise<RoomWaitResult> | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;
    const startedAt = this.now();
    const baseline = options.afterId === undefined ? (this.lastMessageId(roomId) ?? null) : options.afterId;
    const immediate = baseline === null ? room.messages.map(copyMessage) : this.after(room, baseline);
    // `afterId` names a message that is still there: anything newer is the answer.
    // When it names nothing (a client with a stale id), wait from NOW rather than
    // handing back the whole log as if it were new.
    if (options.afterId !== undefined && !this.hasMessage(roomId, options.afterId)) {
      return this.park(roomId, this.lastMessageId(roomId) ?? null, startedAt, options);
    }
    if (immediate.length > 0) {
      return Promise.resolve({
        messages: immediate,
        timedOut: false,
        immediate: true,
        aborted: false,
        waitedMs: 0,
        timeoutMs: options.timeoutMs,
      });
    }
    return this.park(roomId, baseline, startedAt, options);
  }

  /** Test hook / shutdown: settle every parked wait as aborted. */
  cancelWaiters(): void {
    for (const set of [...this.waiters.values()]) {
      for (const waiter of [...set]) {
        this.settle(waiter, {
          messages: [],
          timedOut: false,
          immediate: false,
          aborted: true,
          waitedMs: Math.max(0, this.now() - waiter.startedAt),
          timeoutMs: waiter.timeoutMs,
        });
      }
    }
  }

  /** Whole-store snapshot for persistence, every field copied. */
  snapshot(): RoomSnapshot {
    return {
      version: 1,
      rooms: [...this.rooms.values()].map((room) => ({
        ...room,
        memberSessionIds: [...room.memberSessionIds],
        messages: room.messages.map(copyMessage),
      })),
    };
  }

  /**
   * Replace the store from a snapshot (server boot). Malformed rooms and messages
   * are skipped entry by entry rather than thrown: a corrupt file must not stop
   * the server. The caps hold for what is restored, keeping the newest messages.
   * Does not fire `onChange`: writing back what was just read would be a no-op.
   */
  restore(snapshot: unknown): number {
    const data = snapshot as Partial<RoomSnapshot> | null;
    this.cancelWaiters();
    this.rooms.clear();
    if (!data || data.version !== 1 || !Array.isArray(data.rooms)) return 0;
    for (const raw of data.rooms) {
      const room = readStoredRoom(raw);
      if (!room || this.rooms.has(room.id)) continue;
      if (this.rooms.size >= MAX_ROOMS) break;
      this.rooms.set(room.id, room);
    }
    return this.rooms.size;
  }

  /** Test hook: back to an empty store with no listener or parked waiters. */
  resetForTests(): void {
    this.cancelWaiters();
    this.rooms.clear();
    this.onChange = undefined;
    this.onMirrored = undefined;
  }

  private park(
    roomId: string,
    baseline: string | null,
    startedAt: number,
    options: RoomWaitOptions
  ): Promise<RoomWaitResult> {
    if (options.abortSignal?.aborted) {
      return Promise.resolve({
        messages: [],
        timedOut: false,
        immediate: false,
        aborted: true,
        waitedMs: 0,
        timeoutMs: options.timeoutMs,
      });
    }
    return new Promise<RoomWaitResult>((resolve) => {
      const waiter: RoomWaiter = {
        baseline,
        startedAt,
        timeoutMs: options.timeoutMs,
        timer: setTimeout(() => {
          this.settle(waiter, {
            messages: [],
            timedOut: true,
            immediate: false,
            aborted: false,
            waitedMs: options.timeoutMs,
            timeoutMs: options.timeoutMs,
          });
        }, options.timeoutMs),
        signal: options.abortSignal,
        resolve,
      };
      if (options.abortSignal) {
        waiter.onAbort = () => {
          this.settle(waiter, {
            messages: [],
            timedOut: false,
            immediate: false,
            aborted: true,
            waitedMs: Math.max(0, this.now() - startedAt),
            timeoutMs: options.timeoutMs,
          });
        };
        options.abortSignal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      const set = this.waiters.get(roomId) ?? new Set<RoomWaiter>();
      set.add(waiter);
      this.waiters.set(roomId, set);
    });
  }

  private notifyWaiters(roomId: string): void {
    const set = this.waiters.get(roomId);
    if (!set || set.size === 0) return;
    for (const waiter of [...set]) {
      const messages =
        waiter.baseline === null
          ? (this.rooms.get(roomId)?.messages.map(copyMessage) ?? [])
          : this.after(this.rooms.get(roomId), waiter.baseline);
      if (messages.length === 0) continue;
      this.settle(waiter, {
        messages,
        timedOut: false,
        immediate: false,
        aborted: false,
        waitedMs: Math.max(0, this.now() - waiter.startedAt),
        timeoutMs: waiter.timeoutMs,
      });
    }
  }

  private after(room: StoredRoom | undefined, afterId: string): RoomMessage[] {
    if (!room) return [];
    const index = room.messages.findIndex((m) => m.id === afterId);
    // A stale id whose message was dropped: the log's remainder is the best answer.
    const start = index >= 0 ? index + 1 : 0;
    return room.messages.slice(start).map(copyMessage);
  }

  private settle(waiter: RoomWaiter, result: RoomWaitResult): void {
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    for (const [roomId, set] of [...this.waiters]) {
      if (!set.delete(waiter)) continue;
      if (set.size === 0) this.waiters.delete(roomId);
      break;
    }
    waiter.resolve(result);
  }
}

// ─── Digest and assignment text ──────────────────────────────────────────────

/**
 * The bounded digest an assignment carries into a member's inbox. Newest first,
 * one line per message, with `from`, `kind` and a single-line elision of `text`.
 * The whole thing is capped in UTF-8 bytes; when messages have to go, the OLDEST
 * of the selected window is dropped first (so the newest context survives).
 */
export function buildRoomDigest(room: Pick<Room, 'id' | 'name'>, messages: readonly RoomMessage[]): string {
  if (messages.length === 0) {
    return `[room] ${room.name} (${room.id.slice(0, 8)}) digest: (no messages yet)`;
  }
  const header = `[room] ${room.name} (${room.id.slice(0, 8)}) digest — newest first, last ${Math.min(
    messages.length,
    ROOM_DIGEST_MAX_MESSAGES
  )} of ${messages.length} message(s):`;
  const lines = messages
    .slice(-ROOM_DIGEST_MAX_MESSAGES)
    .reverse()
    .map((message) => `- ${message.from}: [${message.kind}] ${digestLine(message.text)}`);
  const render = (truncated: boolean) =>
    [header, ...lines, ...(truncated ? ['… (older messages truncated)'] : [])].join('\n');

  let text = render(false);
  while (lines.length > 0 && Buffer.byteLength(text, 'utf8') > ROOM_DIGEST_MAX_BYTES) {
    lines.pop();
    text = render(true);
  }
  return text;
}

/** One assignment sentence, followed by the digest (the inbox gets both). */
export function buildAssignmentBrief(digest: string, text: string): string {
  return `${digest}\n\n---\n\nAssignment: ${text}`;
}

/** The one line typed into a member's pane; the digest itself stays in the inbox. */
export function buildAssignmentPrompt(roomName: string, text: string): string {
  return `Room "${roomName}" assignment: ${text} Read your inbox (codeman agent inbox) for the room digest before starting.`;
}

/** Why an assignment text is not a one-line prompt, or undefined when it is. */
export function assignmentTextRefusal(text: string): string | undefined {
  if (text.trim().length === 0) return 'the assignment text must not be empty';
  if (Buffer.byteLength(text, 'utf8') > ROOM_ASSIGNMENT_MAX_BYTES) {
    return `the assignment text is larger than ${ROOM_ASSIGNMENT_MAX_BYTES} bytes; put the detail in the room or a file and keep the prompt one line`;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f-\x9f]/.test(text)) {
    return 'the assignment text must be one printable line (no newlines, tabs or control characters)';
  }
  return undefined;
}

/** Markdown export: roster with state, the dialogue, and the room's system events. */
export function buildRoomExportMarkdown(
  room: Room,
  messages: readonly RoomMessage[],
  members: readonly RoomMemberState[]
): string {
  const iso = (t: number) => new Date(t).toISOString();
  const cell = (value: string) => value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
  const events = messages.filter((m) => m.kind === 'status');
  const out: string[] = [
    `# ${cell(room.name)}`,
    '',
    `- Room: \`${room.id}\``,
    `- Task: ${room.taskId ? `\`${room.taskId}\`` : '—'}`,
    `- Created: ${iso(room.createdAt)}`,
    `- Updated: ${iso(room.updatedAt)}`,
    `- Messages: ${messages.length}`,
    '',
    '## Roster',
    '',
    '| Session | Name | Mode | Status | Live |',
    '| --- | --- | --- | --- | --- |',
    ...members.map(
      (m) =>
        `| \`${cell(m.id)}\` | ${cell(m.name ?? '—')} | ${cell(m.mode ?? '—')} | ${cell(m.status ?? '—')} | ${
          m.alive ? 'yes' : 'no'
        } |`
    ),
    '',
    '## Messages',
    '',
  ];
  if (messages.length === 0) out.push('_(none)_', '');
  for (const message of messages) {
    out.push(`### ${iso(message.createdAt)} · ${message.kind} · \`${message.from}\``, '', message.text, '');
  }
  out.push('## System events', '');
  out.push(`- ${iso(room.createdAt)}: room created with ${members.length} member(s)`);
  for (const event of events) out.push(`- ${iso(event.createdAt)}: ${event.text.replace(/\r?\n/g, ' ')}`);
  out.push('');
  return out.join('\n');
}

/** Runtime guard for values that came from disk or an untyped body. */
export function isRoomMessageKind(value: unknown): value is RoomMessageKind {
  return typeof value === 'string' && (ROOM_MESSAGE_KINDS as readonly string[]).includes(value);
}

// ─── Internals ───────────────────────────────────────────────────────────────

function viewRoom(room: StoredRoom): Room {
  return {
    id: room.id,
    name: room.name,
    ...(room.taskId ? { taskId: room.taskId } : {}),
    memberSessionIds: [...room.memberSessionIds],
    ...(room.owner ? { owner: room.owner } : {}),
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
  };
}

function copyMessage(message: RoomMessage): RoomMessage {
  return { ...message };
}

function dedupe(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** One line, control characters gone, and capped before the whole-digest byte cap. */
function digestLine(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= ROOM_DIGEST_MESSAGE_CHARS) return oneLine;
  return `${oneLine.slice(0, ROOM_DIGEST_MESSAGE_CHARS)}…`;
}

function readStoredRoom(value: unknown): StoredRoom | undefined {
  const room = value as Partial<StoredRoom> | null;
  if (!room || typeof room !== 'object') return undefined;
  if (typeof room.id !== 'string' || room.id.length === 0) return undefined;
  if (typeof room.name !== 'string' || room.name.trim().length === 0) return undefined;
  if (room.name.length > MAX_ROOM_NAME_LENGTH) return undefined;
  if (!Array.isArray(room.memberSessionIds) || !room.memberSessionIds.every((id) => typeof id === 'string')) {
    return undefined;
  }
  if (typeof room.createdAt !== 'number' || !Number.isFinite(room.createdAt)) return undefined;
  if (typeof room.updatedAt !== 'number' || !Number.isFinite(room.updatedAt)) return undefined;
  if (room.owner !== undefined && typeof room.owner !== 'string') return undefined;
  if (room.taskId !== undefined) {
    if (typeof room.taskId !== 'string' || room.taskId.length > MAX_ROOM_TASK_ID_LENGTH) return undefined;
  }
  if (!Array.isArray(room.messages)) return undefined;
  const messages = room.messages
    .filter(
      (message): message is RoomMessage =>
        !!message &&
        typeof message === 'object' &&
        message.roomId === room.id &&
        typeof message.id === 'string' &&
        message.id.length > 0 &&
        typeof message.from === 'string' &&
        message.from.length > 0 &&
        isRoomMessageKind(message.kind) &&
        typeof message.text === 'string' &&
        message.text.trim().length > 0 &&
        Buffer.byteLength(message.text, 'utf8') <= MAX_ROOM_MESSAGE_BYTES &&
        typeof message.createdAt === 'number' &&
        Number.isFinite(message.createdAt) &&
        (message.taskId === undefined || typeof message.taskId === 'string')
    )
    .map(copyMessage)
    .slice(-MAX_ROOM_MESSAGES);
  return {
    id: room.id,
    name: room.name,
    ...(room.taskId ? { taskId: room.taskId } : {}),
    memberSessionIds: dedupe(room.memberSessionIds).slice(0, MAX_ROOM_MEMBERS),
    ...(room.owner ? { owner: room.owner } : {}),
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    messages,
  };
}
