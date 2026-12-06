/**
 * @fileoverview `codeman room …`: context resolution, room-id resolution, the
 * three verbs against a recording fake transport, `--help` metadata, and one real
 * HTTP round trip through the shared transport.
 */

import http from 'node:http';
import { Command } from 'commander';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EXIT,
  resolveRoomContext,
  resolveRoomId,
  roomLink,
  roomPost,
  roomPostTextFromArgs,
  roomRead,
  roomUnlink,
  roomWait,
  type AgentDeps,
} from '../src/cli-room.js';
import { registerRoomCommands } from '../src/cli-room-commands.js';
import { httpRequest, type ApiResponse, type RequestOptions } from '../src/cli-agent.js';

const ROOM = '11111111-2222-4333-8444-555555555555';
const ROOM2 = '99999999-8888-4777-8666-555555555555';

function deps(
  answer: ((options: RequestOptions) => ApiResponse) | ApiResponse[],
  json = false
): AgentDeps & { calls: RequestOptions[]; out: string[]; err: string[] } {
  const calls: RequestOptions[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const queue = Array.isArray(answer) ? [...answer] : undefined;
  return {
    ctx: { apiUrl: 'http://127.0.0.1:1', selfId: '' },
    calls,
    out,
    err,
    json,
    io: { out: (line) => out.push(line), err: (line) => err.push(line) },
    request: async (_ctx, options) => {
      calls.push(options);
      if (queue) {
        const next = queue.shift();
        if (!next) throw new Error('fake transport: no answer queued');
        return next;
      }
      return (answer as (o: RequestOptions) => ApiResponse)(options);
    },
  };
}

function ok(data: unknown): ApiResponse {
  return { status: 200, json: { success: true, data }, text: '' };
}

const rooms = ok({
  rooms: [
    { id: ROOM, name: 'Sprint', memberSessionIds: [], messageCount: 3, lastMessageAt: 1 },
    { id: ROOM2, name: 'Other', memberSessionIds: [], messageCount: 0, lastMessageAt: null },
  ],
});

describe('resolveRoomContext', () => {
  it('uses the inherited API URL and session id inside a pane', () => {
    const ctx = resolveRoomContext(
      { CODEMAN_API_URL: 'http://127.0.0.1:3459', CODEMAN_SESSION_ID: 'session-1' },
      () => ({})
    );
    expect(ctx).toMatchObject({ apiUrl: 'http://127.0.0.1:3459', selfId: 'session-1', auth: undefined });
  });

  it('works outside a managed session with the local default and optional credentials', () => {
    expect(resolveRoomContext({ CODEMAN_PORT: '5000' }, () => ({}))).toMatchObject({
      apiUrl: 'http://127.0.0.1:5000',
      selfId: '',
    });
    expect(resolveRoomContext({ CODEMAN_PASSWORD: 'pw' }, () => ({}))).toMatchObject({
      apiUrl: 'http://127.0.0.1:3000',
      auth: { username: 'admin', password: 'pw' },
    });
  });
});

describe('resolveRoomId', () => {
  it('resolves an exact id, a unique prefix and an exact name', async () => {
    expect(await resolveRoomId(deps([rooms]), ROOM)).toMatchObject({ id: ROOM });
    expect(await resolveRoomId(deps([rooms]), ROOM.slice(0, 8))).toMatchObject({ id: ROOM });
    expect(await resolveRoomId(deps([rooms]), 'sprint')).toMatchObject({ id: ROOM, room: { name: 'Sprint' } });
  });

  it('refuses an empty, unknown or ambiguous room instead of guessing', async () => {
    expect(await resolveRoomId(deps([rooms]), '  ')).toMatchObject({ code: EXIT.refused });
    expect(await resolveRoomId(deps([rooms]), 'nope')).toMatchObject({ code: EXIT.error });
    const sameName = ok({
      rooms: [
        { id: ROOM, name: 'Sprint', memberSessionIds: [] },
        { id: ROOM2, name: 'SPRINT', memberSessionIds: [] },
      ],
    });
    expect(await resolveRoomId(deps([sameName]), 'sprint')).toMatchObject({ code: EXIT.error, error: /ambiguous/ });
  });
});

describe('room verbs', () => {
  it('requires one quoted argument for post text', () => {
    expect(roomPostTextFromArgs(['- a\n- b'])).toEqual({ text: '- a\n- b' });
    expect(roomPostTextFromArgs(['a', 'b'])).toMatchObject({ error: /ONE argument/ });
  });

  it('posts with the chosen kind and prints the stored id', async () => {
    const d = deps([rooms, ok({ message: { id: 'abcdef12-0000-4000-8000-000000000000' }, pending: 4 })]);
    expect(await roomPost(d, { room: ROOM, text: 'hello', kind: 'request' })).toBe(0);
    expect(d.calls[1]).toMatchObject({
      method: 'POST',
      path: `/api/v1/rooms/${ROOM}/messages`,
      body: { text: 'hello', kind: 'request' },
    });
    expect(d.out.join('\n')).toContain('posted abcdef12 to Sprint (request, 4 message(s))');
  });

  it('refuses an empty message, an invalid kind and an empty room', async () => {
    const empty = deps([rooms]);
    expect(await roomPost(empty, { room: ROOM, text: '   ' })).toBe(EXIT.refused);
    expect(empty.calls).toHaveLength(0);

    const kind = deps([rooms]);
    expect(await roomPost(kind, { room: ROOM, text: 'x', kind: 'chat' })).toBe(EXIT.refused);
    expect(kind.calls).toHaveLength(0);

    const noRoom = deps([rooms]);
    expect(await roomPost(noRoom, { room: '', text: 'x' })).toBe(EXIT.refused);
  });

  it('reads with since/limit and prints every message', async () => {
    const d = deps([
      rooms,
      ok({
        messages: [{ id: 'm1', roomId: ROOM, from: 'human:joe', kind: 'note', text: 'hello', createdAt: Date.now() }],
        total: 1,
        hasMore: false,
      }),
    ]);
    expect(await roomRead(d, { room: 'Sprint', since: 'm0', limit: 10 })).toBe(0);
    expect(d.calls[1]).toMatchObject({
      method: 'GET',
      path: `/api/v1/rooms/${ROOM}/messages`,
      query: { since: 'm0', limit: 10 },
    });
    expect(d.out.join('\n')).toContain('hello');
    expect(d.out.join('\n')).toContain('human:joe');
  });

  it('prints JSON unchanged for read/wait/post with --json', async () => {
    const read = deps([rooms, ok({ messages: [], total: 0, hasMore: false })], true);
    expect(await roomRead(read, { room: ROOM })).toBe(0);
    expect(JSON.parse(read.out[0])).toEqual({ messages: [], total: 0, hasMore: false });

    const wait = deps([rooms, ok({ messages: [], total: 0, wait: { timedOut: true } })], true);
    expect(await roomWait(wait, { room: ROOM, timeoutMs: 10 })).toBe(1);
    expect(JSON.parse(wait.out[0]).wait.timedOut).toBe(true);
  });

  it('wait returns 0 with the message and 1 on timeout', async () => {
    const message = {
      id: 'm1',
      roomId: ROOM,
      from: 'session-a',
      kind: 'result',
      text: 'done',
      createdAt: Date.now(),
    };
    const arrived = deps([rooms, ok({ messages: [message], total: 1, wait: { timedOut: false } })]);
    expect(await roomWait(arrived, { room: ROOM, timeoutMs: 1_000 })).toBe(0);
    expect(arrived.calls[1]).toMatchObject({ query: { wait: 1_000 }, timeoutMs: 11_000 });
    expect(arrived.out.join('\n')).toContain('done');

    const timedOut = deps([rooms, ok({ messages: [], total: 0, wait: { timedOut: true } })]);
    expect(await roomWait(timedOut, { room: ROOM, timeoutMs: 5 })).toBe(1);
    expect(timedOut.err.join('\n')).toContain('timed out');
  });

  it('links and unlinks a task through PATCH', async () => {
    const linked = deps([
      rooms,
      ok({ id: ROOM, name: 'Sprint', memberSessionIds: [], taskId: 'tsk_0123456789abcdef', messages: [] }),
    ]);
    expect(await roomLink(linked, { room: 'Sprint', taskId: ' tsk_0123456789abcdef ' })).toBe(0);
    expect(linked.calls[1]).toMatchObject({
      method: 'PATCH',
      path: `/api/v1/rooms/${ROOM}`,
      body: { taskId: 'tsk_0123456789abcdef' },
    });
    expect(linked.out.join('\n')).toContain('linked Sprint to task tsk_0123456789abcdef');

    const unlinked = deps([rooms, ok({ id: ROOM, name: 'Sprint', memberSessionIds: [], messages: [] })], true);
    expect(await roomUnlink(unlinked, { room: ROOM })).toBe(0);
    expect(unlinked.calls[1]).toMatchObject({ method: 'PATCH', body: { taskId: null } });
    expect(JSON.parse(unlinked.out[0])).toMatchObject({ id: ROOM, name: 'Sprint' });

    const empty = deps([rooms]);
    expect(await roomLink(empty, { room: ROOM, taskId: '  ' })).toBe(EXIT.refused);
    expect(empty.calls).toHaveLength(0);
  });
});

describe('registerRoomCommands', () => {
  it('registers post/read/wait/link/unlink with their options and help text', () => {
    const program = new Command();
    registerRoomCommands(program);
    const room = program.commands.find((command) => command.name() === 'room');
    expect(room).toBeDefined();
    expect(room!.commands.map((command) => command.name())).toEqual(['post', 'read', 'wait', 'link', 'unlink']);
    expect(room!.helpInformation()).toContain('post');
    expect(room!.helpInformation()).toContain('wait');
    expect(room!.helpInformation()).toContain('link');
    expect(room!.helpInformation()).toContain('unlink');

    const post = room!.commands.find((command) => command.name() === 'post')!;
    expect(post.options.map((option) => option.long)).toEqual(expect.arrayContaining(['--kind', '--json']));
    expect(post.description()).toMatch(/Nothing is typed into any session/);

    const wait = room!.commands.find((command) => command.name() === 'wait')!;
    const timeout = wait.options.find((option) => option.long === '--timeout')!;
    expect(timeout.defaultValue).toBe('300000');

    const link = room!.commands.find((command) => command.name() === 'link')!;
    expect(link.registeredArguments.map((argument) => argument.name())).toEqual(['room', 'task']);
  });
});

describe('real transport', () => {
  let server: http.Server;
  let apiUrl: string;
  const seen: Array<{ method?: string; url?: string; body: string }> = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString('utf-8') });
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/v1/rooms') {
          res.end(
            JSON.stringify({ success: true, data: { rooms: [{ id: ROOM, name: 'Sprint', memberSessionIds: [] }] } })
          );
        } else if (req.method === 'POST' && req.url === `/api/v1/rooms/${ROOM}/messages`) {
          res.end(JSON.stringify({ success: true, data: { message: { id: 'm1' }, pending: 1 } }));
        } else if (req.method === 'PATCH' && req.url === `/api/v1/rooms/${ROOM}`) {
          res.end(
            JSON.stringify({
              success: true,
              data: { id: ROOM, name: 'Sprint', taskId: 'tsk_0123456789abcdef', memberSessionIds: [] },
            })
          );
        } else {
          res.statusCode = 404;
          res.end(JSON.stringify({ success: false, errorCode: 'NOT_FOUND', error: 'no' }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    apiUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('posts through httpRequest with the same headers and body the CLI uses', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const d: AgentDeps = {
      ctx: { apiUrl, selfId: 'session-a' },
      request: httpRequest,
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      json: true,
    };
    expect(await roomPost(d, { room: 'Sprint', text: 'over http', kind: 'note' })).toBe(0);
    const post = seen.find((entry) => entry.method === 'POST')!;
    expect(post.body).toBe(JSON.stringify({ text: 'over http', kind: 'note' }));
    expect(JSON.parse(out[0])).toMatchObject({ message: { id: 'm1' }, pending: 1 });
  });

  it('sends PATCH through the real transport for a link', async () => {
    const out: string[] = [];
    const d: AgentDeps = {
      ctx: { apiUrl, selfId: 'session-a' },
      request: httpRequest,
      io: { out: (line) => out.push(line), err: () => undefined },
      json: true,
    };
    expect(await roomLink(d, { room: 'Sprint', taskId: 'tsk_0123456789abcdef' })).toBe(0);
    const patch = seen.find((entry) => entry.method === 'PATCH')!;
    expect(patch.url).toBe(`/api/v1/rooms/${ROOM}`);
    expect(patch.body).toBe(JSON.stringify({ taskId: 'tsk_0123456789abcdef' }));
    expect(JSON.parse(out[0])).toMatchObject({ taskId: 'tsk_0123456789abcdef' });
  });
});
