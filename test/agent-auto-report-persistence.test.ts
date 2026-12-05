/**
 * @fileoverview Durable auto-report hashes (src/web/agent-auto-report-persistence.ts).
 *
 * A restart must not re-post the last response, a failed post must stay attempted, and
 * a deleted session must be forgotten. Everything runs against a temp file, never the
 * real data dir; the default path is tested separately by pointing CODEMAN_DATA_DIR at
 * the same temp dir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AutoReportService,
  MAX_AUTO_REPORT_HASHES,
  hashAutoReportResponse,
  type AutoReportPorts,
  type AutoReportSession,
} from '../src/web/agent-auto-report.js';
import { AutoReportPersistence } from '../src/web/agent-auto-report-persistence.js';

const CHILD = 'child-session';
const PARENT = 'parent-session';
const RESPONSE = 'Implemented the parser and ran the tests.';

function harness(file: string, over: Partial<AutoReportPorts> = {}) {
  const posts: Array<{ parentId: string; fromId: string; text: string }> = [];
  const info: AutoReportSession = {
    parentSessionId: PARENT,
    name: 'worker-a',
    hasCompletedTurn: true,
    keepAliveTurn: false,
  };
  const ports: AutoReportPorts = {
    setting: async () => true,
    session: () => info,
    idle: () => true,
    lastResponse: async () => RESPONSE,
    post: (parentId, fromId, text) => {
      posts.push({ parentId, fromId, text });
      return { ok: true };
    },
    wakeInbox: () => {},
    persistence: new AutoReportPersistence(() => file),
    ...over,
  };
  return { service: new AutoReportService(ports), posts };
}

describe('AutoReportPersistence', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codeman-autoreport-'));
    file = join(dir, 'agent-auto-report.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('writes the hash on success and a new service loads it, so a restart does not repost', async () => {
    const first = harness(file);
    await expect(first.service.maybeReport(CHILD)).resolves.toBe(true);
    expect(first.posts).toHaveLength(1);

    const hash = hashAutoReportResponse(RESPONSE);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ [CHILD]: hash });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.tmp`)).toBe(false);

    const restarted = harness(file);
    expect(restarted.service.reportedHashFor(CHILD)).toBe(hash);
    await expect(restarted.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(restarted.posts).toEqual([]);
  });

  it('persists a failed post as attempted, so a restart does not retry it', async () => {
    const first = harness(file, { post: () => ({ ok: false, reason: 'inbox-full-bytes' }) });
    await expect(first.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ [CHILD]: hashAutoReportResponse(RESPONSE) });

    const restarted = harness(file);
    expect(restarted.service.reportedHashFor(CHILD)).toBe(hashAutoReportResponse(RESPONSE));
    await expect(restarted.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(restarted.posts).toEqual([]);
  });

  it('forget removes the entry and persists, so a restart reports again', async () => {
    const first = harness(file);
    await expect(first.service.maybeReport(CHILD)).resolves.toBe(true);

    first.service.forget(CHILD);
    expect(first.service.reportedHashFor(CHILD)).toBeUndefined();
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({});

    const restarted = harness(file);
    await expect(restarted.service.maybeReport(CHILD)).resolves.toBe(true);
    expect(restarted.posts).toHaveLength(1);
  });

  it('ignores a corrupt file and reports normally', async () => {
    writeFileSync(file, '{not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const h = harness(file);
    expect(h.service.reportedHashFor(CHILD)).toBeUndefined();
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('[AutoReport]');
  });

  it('ignores invalid entries but keeps the valid hashes', () => {
    const valid = hashAutoReportResponse(RESPONSE);
    writeFileSync(file, JSON.stringify({ [CHILD]: valid, bad: 'not-a-hash', empty: '', truncated: valid.slice(1) }));

    const loaded = new AutoReportPersistence(() => file).load();
    expect([...loaded]).toEqual([[CHILD, valid]]);
  });

  it('caps load and save at the newest MAX_AUTO_REPORT_HASHES entries', () => {
    const entries: Record<string, string> = {};
    for (let i = 0; i < MAX_AUTO_REPORT_HASHES + 5; i++) {
      entries[`session-${String(i).padStart(4, '0')}`] = hashAutoReportResponse(`response-${i}`);
    }
    writeFileSync(file, JSON.stringify(entries));

    const loaded = new AutoReportPersistence(() => file).load();
    expect(loaded.size).toBe(MAX_AUTO_REPORT_HASHES);
    expect(loaded.has('session-0000')).toBe(false);
    expect(loaded.has('session-0004')).toBe(false);
    expect(loaded.has('session-0005')).toBe(true);
    expect(loaded.has(`session-${String(MAX_AUTO_REPORT_HASHES + 4).padStart(4, '0')}`)).toBe(true);

    // A direct save of more than the cap also writes only the newest entries.
    new AutoReportPersistence(() => file).save(new Map(Object.entries(entries)));
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf-8')))).toHaveLength(MAX_AUTO_REPORT_HASHES);
  });

  it('caps the in-memory map when a new report arrives, dropping the least recent', async () => {
    const entries: Record<string, string> = {};
    for (let i = 0; i < MAX_AUTO_REPORT_HASHES; i++) {
      entries[`session-${String(i).padStart(4, '0')}`] = hashAutoReportResponse(`response-${i}`);
    }
    writeFileSync(file, JSON.stringify(entries));

    const h = harness(file);
    await expect(h.service.maybeReport(CHILD)).resolves.toBe(true);

    const hash = hashAutoReportResponse(RESPONSE);
    expect(h.service.reportedHashFor(CHILD)).toBe(hash);
    const onDisk = JSON.parse(readFileSync(file, 'utf-8')) as Record<string, string>;
    expect(Object.keys(onDisk)).toHaveLength(MAX_AUTO_REPORT_HASHES);
    expect(onDisk[CHILD]).toBe(hash);
    expect(onDisk['session-0000']).toBeUndefined();
  });

  it('prunes hashes for sessions that did not come back and persists the keep set', () => {
    const liveHash = hashAutoReportResponse('live');
    const deadHash = hashAutoReportResponse('dead');
    writeFileSync(file, JSON.stringify({ live: liveHash, dead: deadHash }));

    const h = harness(file);
    expect(h.service.reportedHashFor('dead')).toBe(deadHash);
    expect(h.service.prune(['live'])).toBe(1);
    expect(h.service.reportedHashFor('dead')).toBeUndefined();
    expect(h.service.reportedHashFor('live')).toBe(liveHash);
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ live: liveHash });
  });

  it('writes no file for a parentless session', async () => {
    const h = harness(file, {
      session: () => ({ name: 'my-own-session', hasCompletedTurn: true, keepAliveTurn: false }),
    });

    await expect(h.service.maybeReport(CHILD)).resolves.toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it('uses the data dir and honours CODEMAN_DATA_DIR for the default path', () => {
    const previous = process.env.CODEMAN_DATA_DIR;
    process.env.CODEMAN_DATA_DIR = dir;
    try {
      const persistence = new AutoReportPersistence();
      const hash = hashAutoReportResponse(RESPONSE);
      persistence.save(new Map([[CHILD, hash]]));

      expect(existsSync(join(dir, 'agent-auto-report.json'))).toBe(true);
      expect(persistence.load().get(CHILD)).toBe(hash);
    } finally {
      if (previous === undefined) delete process.env.CODEMAN_DATA_DIR;
      else process.env.CODEMAN_DATA_DIR = previous;
    }
  });
});
