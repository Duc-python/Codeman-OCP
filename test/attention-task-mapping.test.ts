/**
 * Server-side attention mapping: a session-derived item learns its first-class Task id and a
 * `#task=` deep link, and never carries the id when the item's owner cannot see the task.
 *
 * Constructed like `test/agent-auto-report-server.test.ts`: no listening server, just the
 * private helpers the push/auto-report paths use.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebServer } from '../src/web/server.js';
import { attentionStore } from '../src/web/attention.js';
import { SseEvent } from '../src/web/sse-events.js';
import type { TaskStore } from '../src/task-store.js';

type FakeSession = { id: string; name: string; owner?: string };

interface ServerHelpers {
  tasks: TaskStore;
  notePush: (event: string, data: Record<string, unknown>) => string | null;
  noteReport: (receiverId: string, fromSessionId: string) => void;
}

function serverWithSessions(sessions: FakeSession[]): ServerHelpers {
  const server = new WebServer(0, false, true);
  const internals = server as unknown as {
    sessions: Map<string, FakeSession>;
    taskStore: TaskStore;
    noteAttentionForPush: (event: string, data: Record<string, unknown>) => string | null;
    noteAutoReportAttention: (receiverId: string, fromSessionId: string) => void;
  };
  internals.sessions = new Map(sessions.map((session) => [session.id, session]));
  return {
    tasks: internals.taskStore,
    notePush: (event, data) => internals.noteAttentionForPush.call(server, event, data),
    noteReport: (receiverId, fromSessionId) =>
      internals.noteAutoReportAttention.call(server, receiverId, fromSessionId),
  };
}

function taskFor(tasks: TaskStore, title: string, sessionId: string, owner?: string) {
  const task = tasks.create({
    title,
    goal: 'Do the thing',
    owner,
    caseName: 'case-a',
    repoRoot: '/tmp/case-a',
  });
  tasks.addSession(task.id, sessionId);
  return task;
}

describe('attention task mapping', () => {
  const savedMultiUser = process.env.CODEMAN_MULTIUSER;

  beforeEach(() => {
    attentionStore.reset();
  });

  afterEach(() => {
    attentionStore.reset();
    if (savedMultiUser === undefined) delete process.env.CODEMAN_MULTIUSER;
    else process.env.CODEMAN_MULTIUSER = savedMultiUser;
  });

  it('stamps taskId and a #task deep link on a task session push item', () => {
    const { tasks, notePush } = serverWithSessions([{ id: 's1', name: 'worker' }]);
    const task = taskFor(tasks, 'Ship it', 's1');

    const id = notePush(SseEvent.HookPermissionPrompt, { sessionId: 's1' })!;
    expect(id).toBeTruthy();
    expect(attentionStore.get(id)).toMatchObject({
      kind: 'approval',
      sessionId: 's1',
      taskId: task.id,
      deepLink: `#task=${task.id}`,
    });
  });

  it('keeps #session when the session is not part of a task', () => {
    const { notePush } = serverWithSessions([{ id: 's2', name: 'plain' }]);

    const id = notePush(SseEvent.HookPermissionPrompt, { sessionId: 's2' })!;
    const item = attentionStore.get(id);
    expect(item).toMatchObject({ sessionId: 's2', deepLink: '#session=s2' });
    expect(item?.taskId).toBeUndefined();
  });

  it('stamps the task on an auto-report item', () => {
    const { tasks, noteReport } = serverWithSessions([
      { id: 'lead', name: 'lead' },
      { id: 'child', name: 'worker-a' },
    ]);
    const task = taskFor(tasks, 'Child task', 'child');

    noteReport('lead', 'child');
    expect(attentionStore.list({ now: Date.now() }).items[0]).toMatchObject({
      kind: 'report',
      sessionId: 'child',
      taskId: task.id,
      deepLink: `#task=${task.id}`,
    });
  });

  it('omits the id when the item owner cannot see the task', () => {
    process.env.CODEMAN_MULTIUSER = '1';
    const { tasks, notePush } = serverWithSessions([{ id: 's3', name: 'worker', owner: 'bob' }]);
    taskFor(tasks, 'Alice task', 's3', 'alice');

    const id = notePush(SseEvent.HookPermissionPrompt, { sessionId: 's3' })!;
    const item = attentionStore.get(id);
    expect(item?.owner).toBe('bob');
    expect(item?.taskId).toBeUndefined();
    expect(item?.deepLink).toBe('#session=s3');
  });

  it('stamps the id when the owner matches in multi-user mode', () => {
    process.env.CODEMAN_MULTIUSER = '1';
    const { tasks, notePush } = serverWithSessions([{ id: 's4', name: 'worker', owner: 'alice' }]);
    const task = taskFor(tasks, 'Alice task', 's4', 'alice');

    const id = notePush(SseEvent.HookPermissionPrompt, { sessionId: 's4' })!;
    expect(attentionStore.get(id)).toMatchObject({
      taskId: task.id,
      deepLink: `#task=${task.id}`,
      owner: 'alice',
    });
  });

  it('omits the id for an auto-report the receiver cannot see', () => {
    process.env.CODEMAN_MULTIUSER = '1';
    const { tasks, noteReport } = serverWithSessions([
      { id: 'lead', name: 'lead', owner: 'alice' },
      { id: 'child', name: 'worker', owner: 'bob' },
    ]);
    taskFor(tasks, 'Bob task', 'child', 'bob');

    noteReport('lead', 'child');
    const item = attentionStore.list({ now: Date.now() }).items[0];
    expect(item).toMatchObject({ owner: 'alice', deepLink: '#session=child' });
    expect(item?.taskId).toBeUndefined();
  });
});
