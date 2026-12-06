/**
 * @fileoverview Control Room routes: create/list/read a room, post typed messages,
 * link the room to a workspace Task, assign a brief to one member or all, and
 * export Markdown.
 *
 * Store semantics live in `rooms.ts`; this module owns HTTP, membership and the
 * three side effects a room may have: an assignment writes the bounded digest into
 * each target's agent inbox and types ONE prompt line (the existing assign path),
 * a report from a member is mirrored into the room by the inbox route/server
 * auto-report hook (not here), and a mutation calls the server's broadcast
 * callback with a MINIMAL `room:changed` payload (never message text; the SSE bus
 * is not owner-scoped, so clients re-fetch under their own ACL).
 *
 * Multi-user rules match the rest of the API: a room carries its creator's owner,
 * a caller that cannot access it gets 404 (never 403, so existence does not leak),
 * and a session may act in a room only when it is a member. Humans (no resolvable
 * session header) may post and assign to any room they can access. A member id
 * that is not live is still a valid membership in single-user mode (rooms outlive
 * sessions); an assignment to such a member reports "not live" instead of typing.
 *
 * Linking uses a read-only Task lookup from the server; this module never imports
 * the task store and never creates a Task.
 *
 * @module web/routes/room-routes
 */

import { FastifyInstance, FastifyRequest } from 'fastify';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import {
  RoomAssignSchema,
  RoomCreateSchema,
  RoomMessagePostSchema,
  RoomMessagesQuerySchema,
  RoomUpdateSchema,
} from '../schemas.js';
import {
  abortOnClientHangUp,
  canAccessOwned,
  getAuthUser,
  ownerFor,
  parseBody,
  resolveParentSessionId,
} from '../route-helpers.js';
import { agentInbox, MAX_INBOX_BYTES, MAX_MESSAGES_PER_INBOX, MAX_MESSAGE_BYTES } from '../agent-inbox.js';
import {
  assignmentTextRefusal,
  buildAssignmentBrief,
  buildAssignmentPrompt,
  buildRoomDigest,
  buildRoomExportMarkdown,
  MAX_ROOM_MESSAGE_BYTES,
  ROOM_DIGEST_MAX_MESSAGES,
  ROOM_ID_PREFIX_LENGTH,
  type Room,
  type RoomMemberState,
  type RoomChangeEvent,
  type RoomStore,
  type RoomWaitResult,
} from '../../rooms.js';
import { clampWaitMs } from '../../config/agent-wait.js';
import { isMultiUserMode } from '../../config/multiuser.js';
import type { SessionPort } from '../ports/index.js';

/** A full UUID is a valid member id even when its session is not live (single-user). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** What the room routes need: live sessions plus the room store. */
export interface RoomRouteContext extends SessionPort {
  rooms: RoomStore;
}

/**
 * The minimal event a room mutation broadcasts. It never carries message text:
 * rooms are owner-scoped but the SSE bus is not, so a client re-fetches the room
 * under its own ACL. `taskId` is deliberately omitted too; the refetch has it.
 * Defined in `rooms.ts` so the store's mirror hook emits the same shape without
 * importing the web layer; re-exported here for route consumers.
 */
export type { RoomChangeEvent };

/**
 * Wiring seams kept out of the route context: the broadcast callback (the
 * server owns the SSE bus) and a read-only Task lookup (the room route must not
 * import the task store or its creation path). The lookup is fail-closed: no
 * lookup means a link request answers "task not found".
 */
export interface RoomRouteOptions {
  onRoomChanged?: (change: RoomChangeEvent) => void;
  tasks?: { get(id: string): { owner?: string } | null };
}

export function registerRoomRoutes(app: FastifyInstance, ctx: RoomRouteContext, options: RoomRouteOptions = {}): void {
  const roomOrFail = (req: FastifyRequest, roomId: string) => {
    const room = ctx.rooms.get(roomId);
    if (!room || !canAccessOwned(getAuthUser(req), room.owner)) throw roomNotFound(roomId);
    return room;
  };

  const memberOrError = (req: FastifyRequest, raw: string) => resolveMemberId(ctx, req, raw);

  app.get('/api/rooms', async (req) => {
    const user = getAuthUser(req);
    const rooms = ctx.rooms.list().filter((room) => canAccessOwned(user, room.owner));
    return { success: true, data: { rooms } };
  });

  app.post('/api/rooms', async (req, reply) => {
    const body = parseBody(RoomCreateSchema, req.body);
    const user = getAuthUser(req);
    // A creation link is the same link as PATCH: the task must exist and be visible
    // to this caller. Fail-closed when the server has no task lookup (bare contexts).
    if (body.taskId !== undefined) {
      const task = options.tasks?.get(body.taskId);
      if (!task || !canAccessOwned(user, task.owner)) {
        return createErrorResponse(ApiErrorCode.NOT_FOUND, `Task ${body.taskId} not found`);
      }
    }
    const members: string[] = [];
    const errors: string[] = [];
    for (const raw of body.memberSessionIds ?? []) {
      const member = memberOrError(req, raw);
      if ('error' in member) {
        errors.push(member.error);
        continue;
      }
      if (!members.includes(member.id)) members.push(member.id);
    }
    if (errors.length > 0) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, `Invalid room member: ${errors.join('; ')}`);
    }

    const created = ctx.rooms.create({
      name: body.name,
      taskId: body.taskId,
      memberSessionIds: members,
      owner: ownerFor(req),
    });
    if (!created.ok) {
      switch (created.reason) {
        case 'empty-name':
          return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Room name must not be empty');
        case 'name-too-long':
          return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Room name is too long');
        case 'too-many-members':
          return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'Room has too many members');
        case 'room-limit':
          return createErrorResponse(ApiErrorCode.CONFLICT, 'The room limit has been reached');
      }
    }

    // A status message makes the room's own creation visible in its log and its
    // Markdown "System events" section without a second events model.
    ctx.rooms.post(created.room.id, {
      from: `human:${user.username}`,
      kind: 'status',
      text: `Room created with ${members.length} member(s).`,
      ...(created.room.taskId ? { taskId: created.room.taskId } : {}),
    });

    const room = ctx.rooms.get(created.room.id);
    options.onRoomChanged?.({ roomId: created.room.id, at: room?.updatedAt });
    reply.code(201);
    return { success: true, data: { ...room!, members: memberStates(ctx, room!) } };
  });

  app.get('/api/rooms/:id', async (req) => {
    const { id } = req.params as { id: string };
    const room = roomOrFail(req, id);
    return { success: true, data: { ...room, members: memberStates(ctx, room) } };
  });

  app.patch('/api/rooms/:id', async (req) => {
    const { id } = req.params as { id: string };
    const room = roomOrFail(req, id);
    const body = parseBody(RoomUpdateSchema, req.body);
    // An omitted taskId is a no-op, not a clear: clearing is explicit `null`.
    if (body.taskId === undefined) {
      return { success: true, data: { ...room, members: memberStates(ctx, room) } };
    }
    if (body.taskId !== null) {
      const task = options.tasks?.get(body.taskId);
      if (!task || !canAccessOwned(getAuthUser(req), task.owner)) {
        return createErrorResponse(ApiErrorCode.NOT_FOUND, `Task ${body.taskId} not found`);
      }
    }
    const updated = ctx.rooms.setTaskId(room.id, body.taskId);
    if (!updated.ok) {
      return updated.reason === 'task-too-long'
        ? createErrorResponse(ApiErrorCode.INVALID_INPUT, 'taskId is too long')
        : createErrorResponse(ApiErrorCode.NOT_FOUND, `Room ${room.id} not found`);
    }
    options.onRoomChanged?.({ roomId: updated.room.id, at: updated.room.updatedAt });
    const withMessages = ctx.rooms.get(updated.room.id);
    return { success: true, data: { ...withMessages!, members: memberStates(ctx, withMessages!) } };
  });

  app.get('/api/rooms/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const room = roomOrFail(req, id);
    const query = parseBody(RoomMessagesQuerySchema, req.query);
    reply.header('Cache-Control', 'no-store');

    if (query.wait !== undefined) {
      const timeoutMs = clampWaitMs(query.wait);
      // A `since` that is still in the log is the baseline. A stale one (its message
      // was dropped from the bounded log) waits from NOW: handing the whole log back
      // as if it were new would make a waiter spin through 500 old messages once.
      const since = query.since && ctx.rooms.hasMessage(room.id, query.since) ? query.since : undefined;
      const baseline = since ?? ctx.rooms.lastMessageId(room.id);
      const abort = abortOnClientHangUp(reply);
      const wait =
        (await ctx.rooms.waitForMessages(room.id, {
          ...(baseline ? { afterId: baseline } : {}),
          timeoutMs,
          abortSignal: abort.signal,
        })) ?? emptyWait(timeoutMs);
      return {
        success: true,
        data: {
          roomId: room.id,
          messages: wait.messages,
          total: ctx.rooms.get(room.id)?.messages.length ?? 0,
          lastId: wait.messages.length > 0 ? wait.messages[wait.messages.length - 1].id : (baseline ?? null),
          wait: waitMeta(wait),
        },
      };
    }

    const page = ctx.rooms.messagesAfter(room.id, query.since, query.limit ?? 100);
    return {
      success: true,
      data: {
        roomId: room.id,
        messages: page.messages,
        total: page.total,
        hasMore: page.hasMore,
        lastId: page.messages.length > 0 ? page.messages[page.messages.length - 1].id : (query.since ?? null),
      },
    };
  });

  app.post('/api/rooms/:id/messages', async (req) => {
    const { id } = req.params as { id: string };
    const room = roomOrFail(req, id);
    const body = parseBody(RoomMessagePostSchema, req.body);
    const caller = resolveParentSessionId(ctx, req, undefined, room.owner);
    if (caller && !room.memberSessionIds.includes(caller)) {
      return createErrorResponse(
        ApiErrorCode.FORBIDDEN,
        `Session ${caller.slice(0, 8)} is not a member of room ${room.id.slice(0, 8)}`
      );
    }
    const from = caller ?? `human:${getAuthUser(req).username}`;
    const result = ctx.rooms.post(room.id, {
      from,
      kind: body.kind ?? 'note',
      text: body.text,
      taskId: body.taskId ?? room.taskId,
    });
    if (!result.ok) {
      switch (result.reason) {
        case 'not-found':
          return createErrorResponse(ApiErrorCode.NOT_FOUND, `Room ${room.id} not found`);
        case 'empty':
          return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'text must not be empty');
        case 'too-large':
          return createErrorResponse(
            ApiErrorCode.INVALID_INPUT,
            `Message is larger than ${MAX_ROOM_MESSAGE_BYTES} bytes (UTF-8). Write it to a file in the workspace and post the path.`
          );
        case 'invalid-kind':
          return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'kind is not a room message kind');
        case 'invalid-from':
          return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'from is not a valid sender');
      }
    }
    options.onRoomChanged?.({
      roomId: room.id,
      messageId: result.message.id,
      from: result.message.from,
      kind: result.message.kind,
      at: result.message.createdAt,
    });
    return {
      success: true,
      data: {
        roomId: room.id,
        message: result.message,
        pending: ctx.rooms.get(room.id)?.messages.length ?? 0,
        from,
      },
    };
  });

  app.post('/api/rooms/:id/assign', async (req) => {
    const { id } = req.params as { id: string };
    const room = roomOrFail(req, id);
    const body = parseBody(RoomAssignSchema, req.body);
    const refusal = assignmentTextRefusal(body.text);
    if (refusal) return createErrorResponse(ApiErrorCode.INVALID_INPUT, refusal);
    if (body.all === true && body.sessionId) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'pass either sessionId or all, not both');
    }
    if (body.all !== true && !body.sessionId) {
      return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'pass sessionId, or all: true');
    }

    const caller = resolveParentSessionId(ctx, req, undefined, room.owner);
    if (caller && !room.memberSessionIds.includes(caller)) {
      return createErrorResponse(
        ApiErrorCode.FORBIDDEN,
        `Session ${caller.slice(0, 8)} is not a member of room ${room.id.slice(0, 8)}`
      );
    }

    let targetIds: string[];
    let targetLabel: string;
    if (body.all === true) {
      targetIds = [...room.memberSessionIds];
      if (targetIds.length === 0) {
        return createErrorResponse(ApiErrorCode.INVALID_INPUT, 'The room has no members to assign to');
      }
      targetLabel = `${targetIds.length} member(s)`;
    } else {
      const resolved = memberOrError(req, body.sessionId!);
      if ('error' in resolved) return createErrorResponse(ApiErrorCode.INVALID_INPUT, resolved.error);
      if (!room.memberSessionIds.includes(resolved.id)) {
        return createErrorResponse(
          ApiErrorCode.INVALID_INPUT,
          `Session ${resolved.id.slice(0, 8)} is not a member of this room`
        );
      }
      targetIds = [resolved.id];
      targetLabel = resolved.id.slice(0, 8);
    }

    // Digest BEFORE the assignment event is appended: the brief describes the room
    // as the worker would have found it, not the assignment talking about itself.
    const digest = buildRoomDigest(room, room.messages);
    const brief = buildAssignmentBrief(digest, body.text);
    const prompt = buildAssignmentPrompt(room.name, body.text);
    const from = caller ?? `human:${getAuthUser(req).username}`;
    // Record the assignment before the fan-out, so a worker that reports instantly
    // cannot land its result ahead of the request that caused it. The digest above
    // was built first, so the event does not describe itself.
    const event = ctx.rooms.post(room.id, {
      from,
      kind: 'request',
      text: `Assignment to ${targetLabel}: ${body.text}`,
      ...(room.taskId ? { taskId: room.taskId } : {}),
    });
    if (event.ok) {
      options.onRoomChanged?.({
        roomId: room.id,
        messageId: event.message.id,
        from: event.message.from,
        kind: event.message.kind,
        at: event.message.createdAt,
      });
    }

    const assigned: Array<{
      sessionId: string;
      posted: boolean;
      sent: boolean;
      pending?: number;
      unseen?: number;
      error?: string;
    }> = [];
    for (const targetId of targetIds) {
      if (caller && caller === targetId) {
        assigned.push({ sessionId: targetId, posted: false, sent: false, error: 'refusing: that is me' });
        continue;
      }
      const session = ctx.sessions.get(targetId);
      if (!session) {
        assigned.push({ sessionId: targetId, posted: false, sent: false, error: 'the session is not live' });
        continue;
      }
      const posted = agentInbox.post(targetId, caller ?? null, brief);
      if (!posted.ok) {
        assigned.push({
          sessionId: targetId,
          posted: false,
          sent: false,
          error: inboxFailure(posted.reason),
        });
        continue;
      }

      let sent = false;
      try {
        sent = await session.writeViaMux(`${prompt}\r`, { fromUser: true });
      } catch {
        sent = false;
      }
      if (!sent) sent = session.write(`${prompt}\r`, { fromUser: true });
      assigned.push({
        sessionId: targetId,
        posted: true,
        sent,
        pending: posted.pending,
        unseen: posted.unseen,
        ...(sent
          ? {}
          : {
              error:
                'the brief was stored but the prompt was not delivered (pane exited or the host is asleep without buffering)',
            }),
      });
    }

    return {
      success: true,
      data: {
        roomId: room.id,
        digestBytes: Buffer.byteLength(digest, 'utf8'),
        digestMessages: Math.min(room.messages.length, ROOM_DIGEST_MAX_MESSAGES),
        assigned,
        ...(event.ok ? {} : { eventError: 'the room event could not be stored' }),
      },
    };
  });

  app.post('/api/rooms/:id/export', async (req, reply) => {
    const { id } = req.params as { id: string };
    const room = roomOrFail(req, id);
    const members = memberStates(ctx, room);
    const markdown = buildRoomExportMarkdown(room, room.messages, members);
    const slug = room.name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    reply.header('Content-Type', 'text/markdown; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="room-${slug || room.id.slice(0, 8)}.md"`);
    return markdown;
  });
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function roomNotFound(roomId: string): Error & { statusCode: number; body: unknown } {
  return Object.assign(new Error(`Room ${roomId} not found`), {
    statusCode: 404,
    body: createErrorResponse(ApiErrorCode.NOT_FOUND, `Room ${roomId} not found`),
  });
}

/**
 * Resolve one roster entry. A live session must be accessible to the caller and
 * is canonicalised to its full id; a short id is a unique live prefix. A full UUID
 * that is not live is accepted in single-user mode (a durable room can outlive a
 * session), but multi-user mode requires a live, owned session so another user's
 * id cannot be added blind.
 */
function resolveMemberId(ctx: SessionPort, req: FastifyRequest, raw: string): { id: string } | { error: string } {
  const value = raw.trim();
  if (!value) return { error: 'member session id must not be empty' };
  const live = ctx.sessions.get(value);
  if (live) {
    if (!canAccessOwned(getAuthUser(req), live.owner)) return { error: `session ${value} not found` };
    return { id: live.id };
  }
  if (value.length >= ROOM_ID_PREFIX_LENGTH) {
    const matches = [...ctx.sessions.values()].filter(
      (session) => session.id.startsWith(value) && canAccessOwned(getAuthUser(req), session.owner)
    );
    if (matches.length === 1) return { id: matches[0].id };
    if (matches.length > 1) {
      return { error: `session prefix "${value}" is ambiguous (${matches.map((s) => s.id.slice(0, 13)).join(', ')})` };
    }
  }
  if (isMultiUserMode()) return { error: `session ${value} is not live` };
  if (UUID_RE.test(value)) return { id: value };
  return { error: `no session ${value}` };
}

function memberStates(ctx: SessionPort, room: Room): RoomMemberState[] {
  return room.memberSessionIds.map((id) => {
    const session = ctx.sessions.get(id);
    return session
      ? { id, name: session.name, mode: session.mode, status: session.status, alive: true }
      : { id, alive: false };
  });
}

function inboxFailure(reason: string): string {
  switch (reason) {
    case 'message-too-large':
      return `the brief is larger than ${MAX_MESSAGE_BYTES} bytes`;
    case 'inbox-full-count':
      return `the inbox is full (${MAX_MESSAGES_PER_INBOX} messages); nothing was stored`;
    case 'inbox-full-bytes':
      return `the inbox is full (${MAX_INBOX_BYTES} bytes of pending text); nothing was stored`;
    default:
      return `the brief could not be stored (${reason})`;
  }
}

function waitMeta(wait: RoomWaitResult): Omit<RoomWaitResult, 'messages'> {
  return {
    timedOut: wait.timedOut,
    immediate: wait.immediate,
    aborted: wait.aborted,
    waitedMs: wait.waitedMs,
    timeoutMs: wait.timeoutMs,
  };
}

function emptyWait(timeoutMs: number): RoomWaitResult {
  return {
    messages: [],
    timedOut: false,
    immediate: false,
    aborted: true,
    waitedMs: 0,
    timeoutMs,
  };
}
