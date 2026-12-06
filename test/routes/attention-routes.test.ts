/**
 * Attention feed route tests (src/web/routes/attention-routes.ts) via app.inject().
 *
 * The routes read the process-wide `attentionStore` singleton, so every test
 * drains it before and after; a leaked item would change the counts the next
 * test asserts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { registerAttentionRoutes } from '../../src/web/routes/attention-routes.js';
import { attentionStore } from '../../src/web/attention.js';
import { approvalInbox } from '../../src/web/approval-inbox.js';
import { installRouteErrorHandler } from '../../src/web/route-error-handler.js';
import { httpStatusForErrorCode, type ApiErrorCode } from '../../src/types.js';

async function createHarness(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(fastifyCookie);
  // Multi-user tests pick an identity with headers; single-user mode ignores it.
  app.addHook('onRequest', async (req) => {
    const username = req.headers['x-test-user'];
    if (typeof username === 'string' && username) {
      (req as unknown as { authUser: { username: string; role: 'user' | 'admin' } }).authUser = {
        username,
        role: req.headers['x-test-role'] === 'admin' ? 'admin' : 'user',
      };
    }
  });
  registerAttentionRoutes(app);
  app.addHook('preSerialization', (req, reply, payload: unknown, done) => {
    if (!req.url.startsWith('/api')) return done(null, payload);
    if (payload === null || typeof payload !== 'object') return done(null, payload);
    const p = payload as { success?: unknown; errorCode?: unknown };
    if (p.success === false) {
      if (reply.statusCode === 200 && typeof p.errorCode === 'string') {
        reply.code(httpStatusForErrorCode(p.errorCode as ApiErrorCode));
      }
      return done(null, payload);
    }
    if (p.success === true) return done(null, payload);
    return done(null, { success: true, data: payload });
  });
  installRouteErrorHandler(app);
  await app.ready();
  return app;
}

describe('attention routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    attentionStore.reset();
    for (const item of approvalInbox.listPending()) approvalInbox.dismiss(item.id);
    app = await createHarness();
  });

  afterEach(async () => {
    attentionStore.reset();
    await app.close();
  });

  it('lists newest first with unread and snoozed counts', async () => {
    const first = attentionStore.note({ kind: 'report', title: 'First' }, 1000)!;
    attentionStore.note({ kind: 'error', title: 'Second' }, 2000);
    attentionStore.snooze(first.id, 60);

    const res = await app.inject({ method: 'GET', url: '/api/attention' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.items.map((i: { title: string }) => i.title)).toEqual(['Second']);
    expect(body.data.unread).toBe(1);
    expect(body.data.snoozed).toBe(1);
    expect(body.data.total).toBe(2);

    const all = (await app.inject({ method: 'GET', url: '/api/attention?all=1' })).json();
    expect(all.data.items).toHaveLength(2);
  });

  it('marks one item read idempotently', async () => {
    const item = attentionStore.note({ kind: 'report', title: 'Read me' }, 1000)!;
    const first = await app.inject({ method: 'POST', url: `/api/attention/${item.id}/read` });
    expect(first.statusCode).toBe(200);
    expect(first.json().data.readAt).toBeTypeOf('number');
    const again = await app.inject({ method: 'POST', url: `/api/attention/${item.id}/read` });
    expect(again.statusCode).toBe(200);
    expect(attentionStore.list({ now: Date.now() }).unread).toBe(0);
  });

  it('returns 404 for an unknown item', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/attention/nope/read' });
    expect(res.statusCode).toBe(404);
    expect(res.json().success).toBe(false);
  });

  it('reads all items and snoozes with a bounded body', async () => {
    attentionStore.note({ kind: 'report', title: 'A' }, 1000);
    attentionStore.note({ kind: 'error', title: 'B' }, 2000);
    const readAll = await app.inject({ method: 'POST', url: '/api/attention/read-all' });
    expect(readAll.json().data.read).toBe(2);
    expect(attentionStore.list({ now: Date.now() }).unread).toBe(0);

    const item = attentionStore.note({ kind: 'question', title: 'Snooze me' }, 3000)!;
    const snooze = await app.inject({
      method: 'POST',
      url: `/api/attention/${item.id}/snooze`,
      payload: { minutes: 30 },
    });
    expect(snooze.statusCode).toBe(200);
    expect(snooze.json().data.snoozedUntil).toBeGreaterThan(Date.now());

    const bad = await app.inject({
      method: 'POST',
      url: `/api/attention/${item.id}/snooze`,
      payload: { minutes: 0 },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('sweeps an old approval item whose dialog is gone, but not a fresh one', async () => {
    const old = attentionStore.note(
      { kind: 'approval', title: 'Old permission', sessionId: 'gone-session' },
      Date.now() - 60_000
    )!;
    const fresh = attentionStore.note(
      { kind: 'approval', title: 'Fresh permission', sessionId: 'gone-session-2' },
      Date.now()
    )!;

    const res = await app.inject({ method: 'GET', url: '/api/attention?all=1' });
    expect(res.statusCode).toBe(200);
    const items = res.json().data.items as Array<{ id: string; readAt?: number }>;
    expect(items.find((i) => i.id === old.id)?.readAt).toBeTypeOf('number');
    expect(items.find((i) => i.id === fresh.id)?.readAt).toBeUndefined();
  });

  it('never leaks the internal dedupe key through the API or the snapshot', async () => {
    attentionStore.note({ kind: 'error', title: 'Crash', dedupeKey: 'error:s1', dedupeMs: 60_000 }, 1000);
    const res = await app.inject({ method: 'GET', url: '/api/attention?all=1' });
    expect(res.body).not.toContain('dedupeKey');
    expect(attentionStore.snapshot().items[0]).not.toHaveProperty('dedupeKey');
  });

  it('filters by taskId and keeps all/limit working together', async () => {
    const now = Date.now();
    attentionStore.note({ kind: 'report', title: 'A one', taskId: 'tsk_a' }, now);
    attentionStore.note({ kind: 'error', title: 'B one', taskId: 'tsk_b' }, now + 1);
    const aTwo = attentionStore.note({ kind: 'question', title: 'A two', taskId: 'tsk_a' }, now + 2)!;
    attentionStore.note({ kind: 'report', title: 'No task' }, now + 3);
    attentionStore.snooze(aTwo.id, 60, now + 4);

    const res = await app.inject({ method: 'GET', url: '/api/attention?taskId=tsk_a' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.items.map((i: { title: string }) => i.title)).toEqual(['A one']);
    expect(res.json().data).toMatchObject({ unread: 1, snoozed: 1, total: 2 });

    const history = await app.inject({ method: 'GET', url: '/api/attention?taskId=tsk_a&all=1' });
    expect(history.json().data.items.map((i: { title: string }) => i.title)).toEqual(['A two', 'A one']);
    expect(history.json().data).toMatchObject({ unread: 1, snoozed: 1, total: 2 });

    const limited = await app.inject({ method: 'GET', url: '/api/attention?taskId=tsk_a&all=1&limit=1' });
    expect(limited.json().data.items.map((i: { title: string }) => i.title)).toEqual(['A two']);
    expect(limited.json().data.total).toBe(2);
  });

  it('treats an empty, overlong or repeated taskId as matching nothing, never an error', async () => {
    attentionStore.note({ kind: 'report', title: 'A', taskId: 'tsk_a' }, 1000);
    for (const url of [
      '/api/attention?taskId=',
      `/api/attention?taskId=${'x'.repeat(300)}`,
      '/api/attention?taskId=tsk_a&taskId=tsk_b',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.json().success).toBe(true);
      expect(res.json().data.items).toEqual([]);
      expect(res.json().data.total).toBe(0);
    }

    const unknown = await app.inject({ method: 'GET', url: '/api/attention?taskId=tsk_missing' });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json().data.items).toEqual([]);
    expect(unknown.json().data.total).toBe(0);
  });

  describe('multi-user ownership', () => {
    const savedMultiUser = process.env.CODEMAN_MULTIUSER;

    beforeEach(() => {
      process.env.CODEMAN_MULTIUSER = '1';
    });

    afterEach(() => {
      if (savedMultiUser === undefined) delete process.env.CODEMAN_MULTIUSER;
      else process.env.CODEMAN_MULTIUSER = savedMultiUser;
    });

    it('never returns another owner’s task items through the taskId filter', async () => {
      attentionStore.note({ kind: 'report', title: 'Alice task', taskId: 'tsk_alice', owner: 'alice' }, 1000);
      attentionStore.note({ kind: 'report', title: 'Bob task', taskId: 'tsk_bob', owner: 'bob' }, 2000);

      const alice = await app.inject({
        method: 'GET',
        url: '/api/attention?taskId=tsk_bob',
        headers: { 'x-test-user': 'alice' },
      });
      expect(alice.statusCode).toBe(200);
      expect(alice.json().data.items).toEqual([]);
      expect(alice.json().data).toMatchObject({ unread: 0, snoozed: 0, total: 0 });

      const bob = await app.inject({
        method: 'GET',
        url: '/api/attention?taskId=tsk_bob',
        headers: { 'x-test-user': 'bob' },
      });
      expect(bob.json().data.items.map((i: { title: string }) => i.title)).toEqual(['Bob task']);
      expect(bob.json().data.total).toBe(1);

      // Admins see every owner's items, so the filter narrows but never hides.
      const admin = await app.inject({
        method: 'GET',
        url: '/api/attention?taskId=tsk_bob',
        headers: { 'x-test-user': 'root', 'x-test-role': 'admin' },
      });
      expect(admin.json().data.items.map((i: { title: string }) => i.title)).toEqual(['Bob task']);
    });
  });
});
