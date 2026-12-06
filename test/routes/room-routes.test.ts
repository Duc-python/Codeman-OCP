/**
 * @fileoverview Control Room routes (`src/web/routes/room-routes.ts`) via
 * `app.inject()`: create/list/get, member posting, paged reads and long-poll
 * waits, assign (digest + inbox + one prompt line), Markdown export, multi-user
 * ownership, and the report mirror through the real inbox route.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { registerRoomRoutes } from '../../src/web/routes/room-routes.js';
import { registerInboxRoutes } from '../../src/web/routes/inbox-routes.js';
import { agentInbox } from '../../src/web/agent-inbox.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { httpStatusForErrorCode, type ApiErrorCode, type AuthUser } from '../../src/types.js';
import { createMockRouteContext, createMockSession, type MockRouteContext } from '../mocks/index.js';

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const C = 'cccccccc-3333-4333-8333-333333333333';
const GONE = 'dddddddd-4444-4444-8444-444444444444';
const TASK = 'tsk_0123456789abcdef';
const TASK2 = 'tsk_fedcba9876543210';

let currentUser: AuthUser | undefined;

interface Harness {
  app: FastifyInstance;
  ctx: MockRouteContext;
  tasks: Map<string, { id: string; owner?: string }>;
  changes: Array<Record<string, unknown>>;
}

async function createHarness(): Promise<Harness> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  const ctx = createMockRouteContext({ sessionId: A });
  for (const id of [B, C]) ctx.sessions.set(id, createMockSession(id) as never);
  app.decorateRequest('authUser', undefined);
  app.addHook('onRequest', async (req) => {
    req.authUser = currentUser;
  });
  // The real server binds this to the room store; the inbox report mirror needs it.
  ctx.mirrorReportToRooms = (fromSessionId: string, text: string) => {
    ctx.rooms.mirrorReport(fromSessionId, text);
  };
  const tasks = new Map<string, { id: string; owner?: string }>();
  const changes: Array<Record<string, unknown>> = [];
  registerInboxRoutes(app, ctx as never);
  registerRoomRoutes(app, ctx as never, {
    tasks: { get: (id: string) => tasks.get(id) ?? null },
    onRoomChanged: (change) => changes.push(change),
  });
  app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    const p = payload as { success?: unknown; errorCode?: unknown } | null;
    if (p && p.success === false && reply.statusCode === 200 && typeof p.errorCode === 'string') {
      reply.code(httpStatusForErrorCode(p.errorCode as ApiErrorCode));
    }
    done(null, payload);
  });
  installRouteErrorHandler(app);
  await app.ready();
  return { app, ctx, tasks, changes };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const as = (caller?: string) => (caller ? { 'x-codeman-parent-session': caller } : {});

describe('room routes', () => {
  let h: Harness;

  const create = (payload: Record<string, unknown>) => h.app.inject({ method: 'POST', url: '/api/rooms', payload });
  const patch = (id: string, payload: Record<string, unknown>) =>
    h.app.inject({ method: 'PATCH', url: `/api/rooms/${id}`, payload });
  const list = () => h.app.inject({ method: 'GET', url: '/api/rooms' });
  const get = (id: string) => h.app.inject({ method: 'GET', url: `/api/rooms/${id}` });
  const post = (id: string, payload: Record<string, unknown>, caller?: string) =>
    h.app.inject({ method: 'POST', url: `/api/rooms/${id}/messages`, payload, headers: as(caller) });
  const read = (id: string, query = '') => h.app.inject({ method: 'GET', url: `/api/rooms/${id}/messages${query}` });
  const assign = (id: string, payload: Record<string, unknown>, caller?: string) =>
    h.app.inject({ method: 'POST', url: `/api/rooms/${id}/assign`, payload, headers: as(caller) });
  const exportRoom = (id: string) => h.app.inject({ method: 'POST', url: `/api/rooms/${id}/export` });
  const data = <T = Record<string, unknown>>(res: { body: string }) => JSON.parse(res.body).data as T;

  async function newRoom(members: string[] = [A, B]): Promise<string> {
    const res = await create({ name: 'Sprint', taskId: TASK, memberSessionIds: members });
    expect(res.statusCode).toBe(201);
    return data<{ id: string }>(res).id;
  }

  beforeEach(async () => {
    agentInbox.resetForTests();
    currentUser = undefined;
    delete process.env.CODEMAN_MULTIUSER;
    h = await createHarness();
    h.tasks.set(TASK, { id: TASK });
    h.tasks.set(TASK2, { id: TASK2 });
  });

  afterEach(async () => {
    await h.app.close();
    agentInbox.resetForTests();
    delete process.env.CODEMAN_MULTIUSER;
  });

  it('creates a room with deduped live members and a system status', async () => {
    const res = await create({ name: '  Sprint  ', taskId: TASK, memberSessionIds: [A, A, B] });
    expect(res.statusCode).toBe(201);
    const room = data<{
      id: string;
      name: string;
      taskId: string;
      memberSessionIds: string[];
      messages: unknown[];
      members: unknown[];
    }>(res);
    expect(room.name).toBe('Sprint');
    expect(room.taskId).toBe(TASK);
    expect(room.memberSessionIds).toEqual([A, B]);
    expect(room.members).toHaveLength(2);
    expect(room.messages).toHaveLength(1);
    expect(room.messages[0]).toMatchObject({ from: 'human:admin', kind: 'status' });

    const listed = data<{ rooms: Array<{ id: string; messageCount: number }> }>(await list());
    expect(listed.rooms).toHaveLength(1);
    expect(listed.rooms[0]).toMatchObject({ id: room.id, messageCount: 1 });

    const one = data<{ id: string; messages: Array<{ kind: string }> }>(await get(room.id));
    expect(one.id).toBe(room.id);
    expect(one.messages[0].kind).toBe('status');
    expect(h.changes.at(-1)).toEqual({ roomId: room.id, at: expect.any(Number) });
  });

  it('refuses an empty name and an unknown member', async () => {
    expect((await create({ name: '   ' })).statusCode).toBe(400);
    const res = await create({ name: 'Bad', memberSessionIds: ['nope'] });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/Invalid room member/);
  });

  it('links, replaces and clears a task on PATCH', async () => {
    h.tasks.set(TASK, { id: TASK });
    h.tasks.set(TASK2, { id: TASK2 });
    const id = await newRoom();

    const linked = await patch(id, { taskId: TASK });
    expect(linked.statusCode).toBe(200);
    expect(data<{ taskId: string }>(linked).taskId).toBe(TASK);
    expect(h.ctx.rooms.get(id)?.taskId).toBe(TASK);
    expect(h.changes.at(-1)).toEqual({ roomId: id, at: expect.any(Number) });
    expect(JSON.stringify(h.changes.at(-1))).not.toContain(TASK);

    const relinked = await patch(id, { taskId: TASK2 });
    expect(relinked.statusCode).toBe(200);
    expect(data<{ taskId: string }>(relinked).taskId).toBe(TASK2);

    const cleared = await patch(id, { taskId: null });
    expect(cleared.statusCode).toBe(200);
    expect(data<{ taskId?: string }>(cleared).taskId).toBeUndefined();
    expect(h.ctx.rooms.get(id)?.taskId).toBeUndefined();

    // An omitted taskId is a no-op, not a clear.
    expect(data<{ taskId?: string }>(await patch(id, {})).taskId).toBeUndefined();
  });

  it('refuses an unknown or inaccessible task and an over-long id', async () => {
    const id = await newRoom();
    expect((await patch(id, { taskId: 'tsk_deadbeefdeadbeef' })).statusCode).toBe(404);
    expect((await patch(id, { taskId: 'x'.repeat(101) })).statusCode).toBe(400);

    process.env.CODEMAN_MULTIUSER = '1';
    for (const session of [A, B, C]) (h.ctx.sessions.get(session) as unknown as { owner: string }).owner = 'joe';
    currentUser = { username: 'joe', role: 'user' };
    const joesRoom = data<{ id: string }>(await create({ name: 'Joes room', memberSessionIds: [A] })).id;
    h.tasks.set(TASK, { id: TASK, owner: 'sam' });
    expect((await patch(joesRoom, { taskId: TASK })).statusCode).toBe(404);
    expect(h.ctx.rooms.get(joesRoom)?.taskId).toBeUndefined();

    currentUser = { username: 'sam', role: 'user' };
    expect((await patch(joesRoom, { taskId: TASK })).statusCode).toBe(404);
  });

  it('refuses a creation link to an unknown or foreign task', async () => {
    expect((await create({ name: 'Ghost', taskId: 'tsk_deadbeefdeadbeef' })).statusCode).toBe(404);

    process.env.CODEMAN_MULTIUSER = '1';
    currentUser = { username: 'joe', role: 'user' };
    h.tasks.set(TASK, { id: TASK, owner: 'sam' });
    expect((await create({ name: 'Joes room', taskId: TASK })).statusCode).toBe(404);
  });

  it('posts as a human and as a member, and refuses a non-member session', async () => {
    const id = await newRoom();
    const human = await post(id, { text: 'human note' });
    expect(human.statusCode).toBe(200);
    expect(data(human).message).toMatchObject({ from: 'human:admin', kind: 'note', text: 'human note' });

    const member = await post(id, { text: 'worker result', kind: 'result' }, A);
    expect(member.statusCode).toBe(200);
    expect(data(member).message).toMatchObject({ from: A, kind: 'result' });
    expect(h.changes.at(-1)).toMatchObject({
      roomId: id,
      messageId: data(member).message.id,
      from: A,
      kind: 'result',
    });
    expect(JSON.stringify(h.changes.at(-1))).not.toContain('worker result');

    const outsider = await post(id, { text: 'nope' }, C);
    expect(outsider.statusCode).toBe(403);
  });

  it('walks messages by since/limit and reports the page boundary', async () => {
    const id = await newRoom();
    const one = data<{ message: { id: string } }>(await post(id, { text: 'one' })).message;
    await post(id, { text: 'two' });
    await post(id, { text: 'three' });

    const after = data<{ messages: Array<{ text: string }>; hasMore: boolean }>(await read(id, `?since=${one.id}`));
    expect(after.messages.map((m) => m.text)).toEqual(['two', 'three']);
    expect(after.hasMore).toBe(true);

    const limited = data<{ messages: Array<{ text: string }>; hasMore: boolean }>(await read(id, '?limit=2'));
    expect(limited.messages.map((m) => m.text)).toEqual(['Room created with 2 member(s).', 'one']);
    expect(limited.hasMore).toBe(false);
  });

  it('parks a wait and returns the message posted after it began', async () => {
    const id = await newRoom();
    const waiting = read(id, '?wait=2000');
    await delay(20);
    await post(id, { text: 'wake the room' });
    const res = await waiting;
    expect(res.statusCode).toBe(200);
    const payload = data<{ messages: Array<{ text: string }>; wait: { timedOut: boolean } }>(res);
    expect(payload.messages.map((m) => m.text)).toEqual(['wake the room']);
    expect(payload.wait.timedOut).toBe(false);
  });

  it('returns a 200 timeout for a wait with nothing new', async () => {
    const id = await newRoom();
    const res = await read(id, '?wait=10');
    expect(res.statusCode).toBe(200);
    const payload = data<{ messages: unknown[]; wait: { timedOut: boolean } }>(res);
    expect(payload.messages).toEqual([]);
    expect(payload.wait.timedOut).toBe(true);
  });

  it('assigns to every member: digest in each inbox, one prompt line in each pane', async () => {
    const id = await newRoom([A, B]);
    const res = await assign(id, { text: 'run the targeted test', all: true });
    expect(res.statusCode).toBe(200);
    const payload = data<{
      digestBytes: number;
      assigned: Array<{ sessionId: string; posted: boolean; sent: boolean }>;
    }>(res);
    expect(payload.digestBytes).toBeGreaterThan(0);
    expect(payload.assigned).toHaveLength(2);
    expect(payload.assigned.every((entry) => entry.posted && entry.sent)).toBe(true);

    for (const target of [A, B]) {
      const session = h.ctx.sessions.get(target)! as unknown as { writeBuffer: string[] };
      expect(session.writeBuffer.some((line) => line.includes('run the targeted test'))).toBe(true);
      expect(session.writeBuffer.some((line) => line.endsWith('\r'))).toBe(true);
    }
    const briefA = agentInbox.read(A, { receiver: false }).messages.at(-1)?.text ?? '';
    expect(briefA).toContain('[room] Sprint');
    expect(briefA).toContain('Assignment: run the targeted test');

    const room = data<{ messages: Array<{ kind: string; text: string }> }>(await get(id));
    expect(room.messages.at(-1)).toMatchObject({
      kind: 'request',
      text: 'Assignment to 2 member(s): run the targeted test',
    });
    expect(h.changes.at(-1)).toMatchObject({ roomId: id, from: 'human:admin', kind: 'request' });
    expect(JSON.stringify(h.changes.at(-1))).not.toContain('run the targeted test');
  });

  it('assigns to one member and refuses self, both modes and a non-member target', async () => {
    const id = await newRoom([A, B]);
    const one = await assign(id, { text: 'only B', sessionId: B });
    expect(one.statusCode).toBe(200);
    expect(data<{ assigned: Array<{ sessionId: string; posted: boolean }> }>(one).assigned).toMatchObject([
      { sessionId: B, posted: true },
    ]);
    expect(agentInbox.pendingCount(A)).toBe(0);
    expect(agentInbox.pendingCount(B)).toBe(1);

    const self = await assign(id, { text: 'me', sessionId: A }, A);
    expect(data<{ assigned: Array<{ error?: string }> }>(self).assigned[0].error).toMatch(/that is me/);

    expect((await assign(id, { text: 'both', all: true, sessionId: B })).statusCode).toBe(400);
    expect((await assign(id, { text: 'neither' })).statusCode).toBe(400);
    expect((await assign(id, { text: 'two\nlines' })).statusCode).toBe(400);
    expect((await assign(id, { text: 'not a member', sessionId: C })).statusCode).toBe(400);
  });

  it('bounds the digest injected on assignment', async () => {
    const id = await newRoom([A]);
    for (let i = 0; i < 25; i++) {
      await post(id, { text: `${i}: ${'x'.repeat(500)}` });
    }
    const res = await assign(id, { text: 'summarize', all: true });
    expect(res.statusCode).toBe(200);
    const brief = agentInbox.read(A, { receiver: false }).messages.at(-1)?.text ?? '';
    expect(brief).toContain('newest first');
    expect(brief).toContain('24:');
    expect(brief).not.toContain('- human:admin: [note] 0: ');
    expect(Buffer.byteLength(brief.split('\n\n---\n\n')[0], 'utf8')).toBeLessThanOrEqual(4_096);
  });

  it('reports a non-live member instead of writing into nothing', async () => {
    const id = await newRoom([GONE]);
    const res = await assign(id, { text: 'anyone?', all: true });
    expect(res.statusCode).toBe(200);
    expect(data<{ assigned: Array<{ error?: string }> }>(res).assigned[0].error).toMatch(/not live/);
  });

  it('exports Markdown with roster, dialogue and system events', async () => {
    const id = await newRoom([A, B]);
    await post(id, { text: 'Tests pass.', kind: 'result' }, A);
    const res = await exportRoom(id);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/markdown/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="room-sprint\.md"/);
    expect(res.body).toContain('# Sprint');
    expect(res.body).toContain('## Roster');
    expect(res.body).toContain(`| \`${A}\` | test-session | claude | idle | yes |`);
    expect(res.body).toContain('Tests pass.');
    expect(res.body).toContain('## System events');
    expect(res.body).toContain('Room created with 2 member(s).');
  });

  it('scopes rooms to their owner in multi-user mode', async () => {
    process.env.CODEMAN_MULTIUSER = '1';
    for (const id of [A, B, C]) (h.ctx.sessions.get(id) as unknown as { owner: string }).owner = 'joe';
    currentUser = { username: 'joe', role: 'user' };
    const created = await create({ name: 'Joes room', memberSessionIds: [A] });
    expect(created.statusCode).toBe(201);
    const id = data<{ id: string }>(created).id;

    currentUser = { username: 'sam', role: 'user' };
    expect((await list()).statusCode).toBe(200);
    expect(data<{ rooms: unknown[] }>(await list()).rooms).toEqual([]);
    expect((await get(id)).statusCode).toBe(404);
    expect((await post(id, { text: 'nope' })).statusCode).toBe(404);
    expect((await create({ name: 'Sams room', memberSessionIds: [A] })).statusCode).toBe(400);
  });

  it('mirrors an agent report into the reporter’s room, not a non-member’s', async () => {
    const id = await newRoom([A]);
    const report = (from: string) =>
      h.app.inject({
        method: 'POST',
        url: `/api/sessions/${B}/inbox`,
        payload: { text: 'finished: all green' },
        headers: { ...as(from), 'x-codeman-agent-report': '1' },
      });

    expect((await report(A)).statusCode).toBe(200);
    expect(agentInbox.pendingCount(B)).toBe(1);
    const room = data<{ messages: Array<{ from: string; kind: string; text: string }> }>(await get(id));
    expect(room.messages.at(-1)).toMatchObject({ from: A, kind: 'result', text: 'finished: all green' });

    const before = room.messages.length;
    expect((await report(C)).statusCode).toBe(200);
    expect(agentInbox.pendingCount(B)).toBe(2);
    expect(data<{ messages: unknown[] }>(await get(id)).messages).toHaveLength(before);

    // An ordinary post (no report header) does not mirror.
    await h.app.inject({
      method: 'POST',
      url: `/api/sessions/${B}/inbox`,
      payload: { text: 'just mail' },
      headers: as(A),
    });
    expect(data<{ messages: unknown[] }>(await get(id)).messages).toHaveLength(before);
  });
});
