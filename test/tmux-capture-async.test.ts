/**
 * Async pane capture: the timer/request path that replaced `execSync` with
 * `execFile`, and the per-pane coalescing that keeps concurrent callers on one
 * tmux child.
 *
 * Under VITEST the real runner is disabled (`IS_TEST_MODE`), so a test subclass
 * supplies deferred calls. That is the point: the assertions are about how many
 * children are spawned and when a second caller joins the first, not about tmux
 * itself (the benchmark script covers the real socket).
 */
import { describe, expect, it } from 'vitest';
import { TmuxManager } from '../src/tmux-manager.js';

type RunnerCall = {
  file: string;
  args: string[];
  resolve: (value: string | null) => void;
  reject: (reason: Error) => void;
};

class ScriptedTmuxManager extends TmuxManager {
  readonly calls: RunnerCall[] = [];

  protected override captureTextAsyncRunner():
    | ((file: string, args: string[], opts: { encoding: 'utf8'; timeout: number }) => Promise<string | null>)
    | null {
    return (file, args) =>
      new Promise<string | null>((resolve, reject) => {
        this.calls.push({ file, args, resolve, reject });
      });
  }
}

const PANE = 'codeman-abcdef12';

describe('TmuxManager.capturePaneTextAsync', () => {
  it('runs capture-pane with argv (no shell), the same flags and timeout as the sync path', async () => {
    const manager = new ScriptedTmuxManager();
    const pending = manager.capturePaneTextAsync(PANE, undefined, { styles: true });

    expect(manager.calls).toHaveLength(1);
    const call = manager.calls[0];
    expect(call.file).toBe('tmux');
    expect(call.args).toContain('capture-pane');
    expect(call.args).toContain('-p');
    expect(call.args).toContain('-e');
    expect(call.args.slice(-2)).toEqual(['-t', PANE]);
    // A dedicated `-L <socket>` must stay ahead of the subcommand, exactly like
    // `this.tmux()` in the synchronous method.
    expect(call.args.slice(0, 3)).toEqual(['-L', expect.any(String), 'capture-pane']);

    call.resolve('styled frame');
    await expect(pending).resolves.toBe('styled frame');
  });

  it('coalesces concurrent plain captures for one pane into a single child', async () => {
    const manager = new ScriptedTmuxManager();
    const first = manager.capturePaneTextAsync(PANE);
    const second = manager.capturePaneTextAsync(PANE);
    // Literally the same promise: the second caller does not wait on a copy.
    expect(second).toBe(first);
    expect(manager.calls).toHaveLength(1);

    manager.calls[0].resolve('one frame');
    await expect(first).resolves.toBe('one frame');
    await expect(second).resolves.toBe('one frame');
  });

  it('captures again after the shared call settles', async () => {
    const manager = new ScriptedTmuxManager();
    const first = manager.capturePaneTextAsync(PANE);
    manager.calls[0].resolve('first');
    await first;

    const second = manager.capturePaneTextAsync(PANE);
    expect(manager.calls).toHaveLength(2);
    manager.calls[1].resolve('second');
    await expect(second).resolves.toBe('second');
  });

  it('keeps a styles capture separate from a plain one (the bytes differ)', async () => {
    const manager = new ScriptedTmuxManager();
    const plain = manager.capturePaneTextAsync(PANE);
    const styled = manager.capturePaneTextAsync(PANE, undefined, { styles: true });
    expect(manager.calls).toHaveLength(2);

    manager.calls[0].resolve('plain');
    manager.calls[1].resolve('\x1b[31mstyled\x1b[0m');
    await expect(plain).resolves.toBe('plain');
    await expect(styled).resolves.toBe('\x1b[31mstyled\x1b[0m');
  });

  it('resolves null for a rejected child, and never throws', async () => {
    const manager = new ScriptedTmuxManager();
    const pending = manager.capturePaneTextAsync(PANE);
    manager.calls[0].reject(new Error('tmux timed out'));
    await expect(pending).resolves.toBeNull();
  });

  it('resolves null for an invalid target without spawning tmux', async () => {
    const manager = new ScriptedTmuxManager();
    await expect(manager.capturePaneTextAsync('not-a-codeman-name')).resolves.toBeNull();
    await expect(manager.capturePaneTextAsync(PANE, '../etc')).resolves.toBeNull();
    expect(manager.calls).toHaveLength(0);
  });

  it('resolves null when the runner throws synchronously, so the method never throws', async () => {
    class ThrowingTmuxManager extends TmuxManager {
      protected override captureTextAsyncRunner():
        | ((file: string, args: string[], opts: { encoding: 'utf8'; timeout: number }) => Promise<string | null>)
        | null {
        return () => {
          throw new Error('spawn exploded');
        };
      }
    }
    const manager = new ThrowingTmuxManager();
    await expect(manager.capturePaneTextAsync(PANE)).resolves.toBeNull();
  });

  it('has no async runner under vitest, so the base class resolves null instead of touching tmux', async () => {
    const manager = new TmuxManager();
    await expect(manager.capturePaneTextAsync(PANE)).resolves.toBeNull();
  });
});
