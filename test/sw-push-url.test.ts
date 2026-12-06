/**
 * @fileoverview Which URL a push notification opens.
 *
 * The server now puts the deep link it wants in the payload (`#task=` when the
 * session has an accessible task, otherwise `#session=`). The worker used to
 * rebuild the URL from `sessionId` alone, so a cold-start click always landed on
 * the session and never on the task. Runs the shipped sw.js in a `vm` context
 * and drives its real push listener.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const swJs = readFileSync(resolve(import.meta.dirname, '../src/web/public/sw.js'), 'utf8');

interface ShownNotification {
  title: string;
  options: { data?: { url?: string } };
}

function loadPushListener(pathname = '/sw.js'): {
  onPush: (event: unknown) => void;
  shown: ShownNotification[];
} {
  const listeners = new Map<string, (event: unknown) => void>();
  const shown: ShownNotification[] = [];
  const self = {
    location: { pathname, origin: 'http://localhost' },
    addEventListener: (type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    registration: {
      showNotification: (title: string, options: ShownNotification['options']) => {
        shown.push({ title, options });
        return Promise.resolve();
      },
    },
  };
  vm.runInContext(swJs, vm.createContext({ self, console, caches: {}, fetch: vi.fn(), URL }), {
    filename: 'sw.js',
  });
  const onPush = listeners.get('push');
  expect(onPush, 'sw.js registers a push listener').toBeDefined();
  return { onPush: onPush!, shown };
}

async function push(onPush: (event: unknown) => void, payload: unknown): Promise<void> {
  let work: Promise<unknown> | undefined;
  onPush({
    data: { json: () => payload },
    waitUntil: (promise: Promise<unknown>) => {
      work = promise;
    },
  });
  expect(work, 'push handler passed work to waitUntil').toBeDefined();
  await work;
}

describe('service worker push deep link', () => {
  it('opens the task the server named, under the mount prefix', async () => {
    const { onPush, shown } = loadPushListener('/codeman/sw.js');
    await push(onPush, { title: 'Done', sessionId: 's1', url: '#task=tsk_1' });
    expect(shown).toHaveLength(1);
    expect(shown[0].options.data?.url).toBe('/codeman/#task=tsk_1');
  });

  it('falls back to the session link when the payload has no url', async () => {
    const { onPush, shown } = loadPushListener();
    await push(onPush, { title: 'Done', sessionId: 's1' });
    expect(shown[0].options.data?.url).toBe('/?session=s1');
  });

  it('falls back to the app root when it has neither', async () => {
    const { onPush, shown } = loadPushListener();
    await push(onPush, { title: 'Done' });
    expect(shown[0].options.data?.url).toBe('/');
  });
});
