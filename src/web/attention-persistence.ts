/**
 * @fileoverview Restart snapshot for the attention feed (`web/attention.ts`).
 *
 * Always on, unlike the agent-inbox snapshot: core workspace invariant #6 says
 * attention read state survives a server restart. The file lives under the data
 * dir (`attention.json`), is written 0600 through tmp + rename like
 * `intents.json`, is never indexed by `/api/search`, and is kept off the file
 * viewer by `sensitive-path.ts` (it contains the same one-liners a push payload
 * may carry, never terminal output).
 *
 * Writes are debounced so a burst (a crash loop plus a permission prompt)
 * becomes one write; shutdown flushes. A missing or unreadable file is an empty
 * feed, never a failed boot.
 *
 * @module web/attention-persistence
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { dataPath } from '../config/instance.js';
import { attentionStore, type AttentionStore } from './attention.js';

/** A burst of events becomes one write. */
const WRITE_DEBOUNCE_MS = 250;

export class AttentionPersistence {
  private timer: NodeJS.Timeout | null = null;
  private enabled = false;
  /** Server-attached: broadcast a created/updated item to live clients. */
  private changeListener?: (item: import('./attention.js').AttentionItem, change: 'created' | 'updated') => void;

  constructor(
    private readonly store: AttentionStore = attentionStore,
    /** Resolved per call: test HOMEs change between files. */
    private readonly filePath: () => string = () => dataPath('attention.json'),
    private readonly debounceMs: number = WRITE_DEBOUNCE_MS
  ) {
    // Deliberately NOT wired here: a process that loads this module for a route
    // test must not write to the real data dir. The server calls setEnabled(true)
    // once it is past test-mode setup.
  }

  /** Turn persistence on and attach to the store. Off detaches pending writes. */
  setEnabled(enabled: boolean): void {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    if (enabled) {
      this.store.onChange = (item, change) => {
        this.changeListener?.(item, change);
        this.schedule();
      };
    } else {
      this.cancel();
      if (this.store.onChange) this.store.onChange = undefined;
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Wire the server's SSE broadcast; one listener per process. */
  setChangeListener(
    listener: (item: import('./attention.js').AttentionItem, change: 'created' | 'updated') => void
  ): void {
    this.changeListener = listener;
  }

  /**
   * Boot: load the feed and prune it. Returns how many items were restored. A
   * corrupt file is logged and replaced on the next write.
   */
  load(now: number = Date.now()): number {
    const path = this.filePath();
    if (!existsSync(path)) return 0;
    try {
      return this.store.restore(JSON.parse(readFileSync(path, 'utf-8')), now);
    } catch (err) {
      console.warn(`[Attention] Failed to load ${path}, starting empty:`, err);
      return 0;
    }
  }

  /** Shutdown: write a pending change now instead of losing it with the timer. */
  flush(): void {
    if (!this.timer) return;
    this.cancel();
    this.writeNow();
  }

  /** Test hook: drop a pending write and detach from the store. */
  dispose(): void {
    this.cancel();
    this.setEnabled(false);
    if (this.store.onChange) this.store.onChange = undefined;
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.writeNow();
    }, this.debounceMs);
    // A pending write must not hold the process open; shutdown flushes it explicitly.
    this.timer.unref();
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private writeNow(): void {
    if (!this.enabled) return;
    const path = this.filePath();
    const tmpPath = `${path}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      // 0600: the same text budget as a push payload; still not world-readable.
      rmSync(tmpPath, { force: true });
      writeFileSync(tmpPath, JSON.stringify(this.store.snapshot()), { mode: 0o600 });
      renameSync(tmpPath, path);
    } catch (err) {
      console.warn('[Attention] Failed to persist the attention feed:', err);
    }
  }
}

/** Process-wide persistence, wired by the server at boot. */
export const attentionPersistence = new AttentionPersistence();
