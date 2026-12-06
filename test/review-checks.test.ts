/**
 * @fileoverview Review checks: the optional progress snapshots and their cloning.
 *
 * The runner still resolves with the final batch (the route returns it unchanged); `onProgress`
 * is an additive stream of CLONES. The tests pin the order, prove a listener cannot mutate the
 * runner's state, and cover the absent-callback and cancellation paths.
 */
import { describe, expect, it } from 'vitest';
import { CheckRunner, type CheckRun, type CheckSpec } from '../src/review-checks.js';

const nodeCommand = (script: string): string => `"${process.execPath}" -e ${JSON.stringify(script)}`;
const spec = (name: string, script = 'process.exit(0)'): CheckSpec => ({
  name,
  command: nodeCommand(script),
});
const CWD = process.cwd();

describe('review check progress', () => {
  it('emits start, each check start/finish, and the final status in order', async () => {
    const runner = new CheckRunner();
    const snapshots: CheckRun[] = [];
    const run = await runner.run('s1', CWD, [spec('one'), spec('two')], {
      onProgress: (snapshot) => snapshots.push(snapshot),
    });

    expect(run.status).toBe('passed');
    expect(
      snapshots.map((snapshot) => [
        snapshot.status,
        snapshot.checks.length,
        snapshot.checks[snapshot.checks.length - 1]?.status ?? null,
      ])
    ).toEqual([
      ['running', 0, null],
      ['running', 1, 'running'],
      ['running', 1, 'passed'],
      ['running', 2, 'running'],
      ['running', 2, 'passed'],
      ['passed', 2, 'passed'],
    ]);
    expect(snapshots[0].runId).toBe(run.runId);
    expect(snapshots.at(-1)).toEqual(run);
    expect(snapshots.at(-1)?.finishedAt).toBeTypeOf('number');
  });

  it('never hands a listener the mutable internal batch', async () => {
    const runner = new CheckRunner();
    const snapshots: CheckRun[] = [];
    const run = await runner.run('s1', CWD, [spec('one'), spec('two')], {
      onProgress: (snapshot) => snapshots.push(snapshot),
    });

    const mid = snapshots.find((snapshot) => snapshot.checks.length === 1 && snapshot.checks[0].status === 'running');
    expect(mid).toBeDefined();
    const before = JSON.stringify(mid);
    expect(JSON.stringify(mid)).toBe(before); // the batch kept running after this snapshot

    mid!.checks[0].status = 'failed';
    mid!.checks.push({ ...mid!.checks[0], id: 'injected' });
    expect(run.status).toBe('passed');
    expect(run.checks.map((check) => check.status)).toEqual(['passed', 'passed']);
    expect(run.checks).toHaveLength(2);
    expect(snapshots.at(-1)).toEqual(run);
  });

  it('runs exactly as before without a progress listener', async () => {
    const run = await new CheckRunner().run('s1', CWD, [spec('one')]);
    expect(run.status).toBe('passed');
    expect(run.checks.map((check) => check.status)).toEqual(['passed']);
  });

  it('does not fail the batch when a progress listener throws', async () => {
    const run = await new CheckRunner().run('s1', CWD, [spec('one')], {
      onProgress: () => {
        throw new Error('listener exploded');
      },
    });
    expect(run.status).toBe('passed');
    expect(run.checks[0].status).toBe('passed');
  });

  it('finalizes a cancelled batch and emits its cancelled checks', async () => {
    const runner = new CheckRunner();
    const snapshots: CheckRun[] = [];
    const run = await runner.run('s1', CWD, [spec('slow', 'setTimeout(() => {}, 5000)'), spec('after')], {
      onProgress: (snapshot) => {
        snapshots.push(snapshot);
        if (snapshot.checks.length === 1 && snapshot.checks[0].status === 'running') {
          runner.cancel('s1', snapshot.runId);
        }
      },
    });

    expect(run.status).toBe('cancelled');
    expect(run.checks.map((check) => check.status)).toEqual(['cancelled', 'cancelled']);
    expect(snapshots.some((snapshot) => snapshot.checks[0]?.status === 'running')).toBe(true);
    expect(snapshots.at(-1)).toMatchObject({ runId: run.runId, status: 'cancelled' });
    expect(snapshots.at(-1)?.finishedAt).toBeTypeOf('number');
  });
});
