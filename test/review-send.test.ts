/** @fileoverview Review prompt delivery (src/web/routes/review-routes.ts deliverReviewInput). */

import { describe, expect, it } from 'vitest';
import { deliverReviewInput } from '../src/web/routes/review-routes.js';
import type { Session } from '../src/session.js';

interface FakeSession {
  writes: string[];
  writeViaMux(data: string, options?: { fromUser?: boolean }): Promise<boolean>;
  write(data: string, options?: { fromUser?: boolean }): boolean;
}

function fakeSession(muxResult: boolean): FakeSession {
  return {
    writes: [],
    async writeViaMux(data: string) {
      if (muxResult) this.writes.push(data);
      return muxResult;
    },
    write(data: string) {
      this.writes.push(data);
      return true;
    },
  };
}

describe('deliverReviewInput', () => {
  it('submits the prompt through the mux with a trailing Enter', async () => {
    const session = fakeSession(true);
    expect(await deliverReviewInput(session as unknown as Session, 'Review comments:\n- a.ts:1 fix it')).toBe(true);
    expect(session.writes).toEqual(['Review comments:\n- a.ts:1 fix it\r']);
  });

  it('falls back to the PTY when the mux refuses, still submitting', async () => {
    const session = fakeSession(false);
    expect(await deliverReviewInput(session as unknown as Session, 'Fix these')).toBe(true);
    expect(session.writes).toEqual(['Fix these\r']);
  });

  it('never doubles an Enter the caller already supplied', async () => {
    const session = fakeSession(true);
    await deliverReviewInput(session as unknown as Session, 'Fix these\r');
    expect(session.writes).toEqual(['Fix these\r']);
  });
});
