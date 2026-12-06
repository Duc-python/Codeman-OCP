/**
 * @fileoverview Review comment model, confinement, prompt shape and persistence. Pure/in-memory
 * except the last block, which uses a temp file to pin the atomic 0600 snapshot and best-effort load.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_REVIEW_COMMENTS_PER_SESSION,
  ReviewCommentError,
  ReviewCommentsStore,
  buildReviewPrompt,
  normalizeReviewFilePath,
  type ReviewComment,
} from '../src/review-comments.js';

const comment = (over: Partial<ReviewComment> = {}): ReviewComment => ({
  id: 'rc_1',
  sessionId: 'abcdef123456',
  file: 'src/a.ts',
  line: 42,
  side: 'new',
  body: 'Use an idempotency key.',
  resolved: false,
  createdAt: 1,
  ...over,
});

describe('normalizeReviewFilePath', () => {
  it('accepts a relative path, normalizes separators and resolves . segments', () => {
    expect(normalizeReviewFilePath('/work/repo', 'src/a.ts')).toBe('src/a.ts');
    expect(normalizeReviewFilePath('/work/repo', './src//a.ts')).toBe('src/a.ts');
    expect(normalizeReviewFilePath('/work/repo', 'src/../src/b.ts')).toBe('src/b.ts');
  });

  it.each([
    ['parent escape', '../secret.ts'],
    ['nested parent escape', 'src/../../secret.ts'],
    ['absolute path', '/etc/passwd'],
    ['empty', ''],
    ['dot only', '.'],
    ['NUL byte', 'src/a\0.ts'],
  ])('refuses %s', (_name, file) => {
    expect(normalizeReviewFilePath('/work/repo', file)).toBeNull();
  });
});

describe('ReviewCommentsStore', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('adds, lists, patches and removes comments, oldest first', () => {
    const store = new ReviewCommentsStore(null);
    const first = store.add({ sessionId: 's1', file: 'a.ts', line: 1, body: 'First' });
    const second = store.add({ sessionId: 's1', file: 'b.ts', line: 2, side: 'old', body: 'Second' });
    expect(first).toMatchObject({ sessionId: 's1', file: 'a.ts', side: 'new', resolved: false });
    expect(first.sentAt).toBeUndefined();
    expect(store.list('s1').map((c) => c.id)).toEqual([first.id, second.id]);
    expect(store.list('other')).toEqual([]);

    const patched = store.update('s1', first.id, { body: 'Changed', resolved: true });
    expect(patched).toMatchObject({ id: first.id, body: 'Changed', resolved: true });
    expect(store.unresolved('s1').map((c) => c.id)).toEqual([second.id]);

    expect(store.remove('s1', second.id)).toBe(true);
    expect(store.remove('s1', second.id)).toBe(false);
    expect(store.list('s1')).toHaveLength(1);
  });

  it('returns null / false for a comment that belongs to another session', () => {
    const store = new ReviewCommentsStore(null);
    const c = store.add({ sessionId: 's1', file: 'a.ts', line: 1, body: 'x' });
    expect(store.update('s2', c.id, { resolved: true })).toBeNull();
    expect(store.remove('s2', c.id)).toBe(false);
    expect(store.list('s1')).toHaveLength(1);
  });

  it('refuses an empty body, a bad line, a bad side and a body over the byte cap', () => {
    const store = new ReviewCommentsStore(null);
    expect(() => store.add({ sessionId: 's1', file: 'a.ts', line: 1, body: '   ' })).toThrow(ReviewCommentError);
    expect(() => store.add({ sessionId: 's1', file: 'a.ts', line: 0, body: 'x' })).toThrow(ReviewCommentError);
    expect(() => store.add({ sessionId: 's1', file: 'a.ts', line: 1, body: 'x', side: 'sideways' as never })).toThrow(
      ReviewCommentError
    );
    expect(() => store.add({ sessionId: 's1', file: 'a.ts', line: 1, body: 'x'.repeat(5000) })).toThrow(
      ReviewCommentError
    );
  });

  it('caps one session at the per-session bound and refuses the next', () => {
    const store = new ReviewCommentsStore(null);
    for (let i = 0; i < MAX_REVIEW_COMMENTS_PER_SESSION; i++) {
      store.add({ sessionId: 's1', file: 'a.ts', line: i + 1, body: `note ${i}` });
    }
    expect(store.list('s1')).toHaveLength(MAX_REVIEW_COMMENTS_PER_SESSION);
    try {
      store.add({ sessionId: 's1', file: 'a.ts', line: 1, body: 'one more' });
      throw new Error('expected the store to refuse');
    } catch (err) {
      expect(err).toBeInstanceOf(ReviewCommentError);
      expect((err as ReviewCommentError).code).toBe('limit');
    }
  });

  it('marks sent once and keeps the first send timestamp', () => {
    const store = new ReviewCommentsStore(null);
    const c = store.add({ sessionId: 's1', file: 'a.ts', line: 1, body: 'x' });
    const [sent] = store.markSent('s1', [c.id]);
    expect(sent.sentAt).toBeTypeOf('number');
    const first = sent.sentAt;
    const [again] = store.markSent('s1', [c.id]);
    expect(again.sentAt).toBe(first);
    expect(store.markSent('s1', ['missing'])).toEqual([]);
  });

  it('persists atomically as mode 0600 and loads into a new store', () => {
    dir = mkdtempSync(join(tmpdir(), 'review-comments-'));
    const path = join(dir, 'review-comments.json');
    const store = new ReviewCommentsStore(path);
    const c = store.add({ sessionId: 's1', file: 'src/a.ts', line: 7, body: 'Persist me', author: 'alice' });
    store.update('s1', c.id, { resolved: true });
    store.markSent('s1', [c.id]);

    const raw = readFileSync(path, 'utf8');
    expect(JSON.parse(raw)).toMatchObject({
      version: 1,
      comments: { s1: [{ id: c.id, resolved: true, author: 'alice' }] },
    });
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);

    const reopened = new ReviewCommentsStore(path);
    expect(reopened.list('s1')).toEqual(store.list('s1'));
  });

  it('treats an unreadable file as an empty store instead of failing construction', () => {
    dir = mkdtempSync(join(tmpdir(), 'review-comments-'));
    const path = join(dir, 'review-comments.json');
    writeFileSync(path, '{not json');
    const store = new ReviewCommentsStore(path);
    expect(store.list('s1')).toEqual([]);
    store.add({ sessionId: 's1', file: 'a.ts', line: 1, body: 'recovered' });
    expect(JSON.parse(readFileSync(path, 'utf8')).comments.s1).toHaveLength(1);
  });
});

describe('buildReviewPrompt', () => {
  it('renders the focused prompt: session, goal, file:line side and a single-line body', () => {
    const prompt = buildReviewPrompt({
      sessionId: 'abcdef123456',
      goal: 'Fix checkout retries',
      comments: [
        comment({
          id: 'rc_1',
          file: 'src/checkout.ts',
          line: 42,
          side: 'new',
          body: 'Use an idempotency key.\nThank you.',
        }),
        comment({ id: 'rc_2', file: 'src/checkout.test.ts', line: 18, side: 'old', body: 'Add a 30s timeout case.' }),
      ],
    });
    expect(prompt).toBe(
      [
        'Review comments on session abcdef12:',
        '',
        'Task goal: Fix checkout retries',
        '- src/checkout.ts:42 (new): Use an idempotency key. Thank you.',
        '- src/checkout.test.ts:18 (old): Add a 30s timeout case.',
        '',
        'Fix these, run the relevant checks, then report back.',
      ].join('\n')
    );
  });

  it('refuses an empty comment set instead of producing an empty prompt', () => {
    expect(() => buildReviewPrompt({ sessionId: 's', comments: [] })).toThrow(ReviewCommentError);
  });
});
