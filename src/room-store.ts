/**
 * @fileoverview Durable snapshot of Control Room messages, so a room survives a
 * server restart (the sessions themselves keep running in tmux across it).
 *
 * Unlike the agent inbox this store is always on outside test mode: a room is a
 * durable log by contract, not an opt-in mailbox. The rules:
 * - Its own file under `dataPath()` (`rooms.json`), written 0600 through tmp +
 *   rename like `state.json` and `agent-inbox.json`: messages carry the same kind
 *   of text a prompt does. It is never read by `/api/search` and `sensitive-path.ts`
 *   keeps the file viewer off it.
 * - Writes are debounced (a burst of posts is one write) and flushed on shutdown.
 * - A missing or corrupt file is an empty store, never a failed boot.
 * - Test mode does not load OR write: a route test must not touch the user's real
 *   rooms, and disabling it must not delete their file.
 *
 * @module room-store
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { dataPath } from './config/instance.js';
import { RoomStore } from './rooms.js';

/** A burst of posts (a report mirrored into several rooms) becomes one write. */
const WRITE_DEBOUNCE_MS = 250;

export class RoomPersistence {
  private enabled = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly store: RoomStore,
    /** Resolved per call: test HOMEs change between files. */
    private readonly filePath: () => string = () => dataPath('rooms.json'),
    private readonly debounceMs: number = WRITE_DEBOUNCE_MS
  ) {
    this.store.onChange = () => this.schedule();
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Boot: enable persistence and, when it is on, load the snapshot into the store.
   * Returns how many rooms were restored. A missing or unreadable file is an
   * empty store, never a failed boot. `enabled: false` (test mode) leaves any
   * existing file exactly where it is.
   */
  load(enabled: boolean): number {
    this.enabled = enabled;
    if (!enabled) return 0;
    const path = this.filePath();
    if (!existsSync(path)) return 0;
    try {
      return this.store.restore(JSON.parse(readFileSync(path, 'utf-8')));
    } catch (err) {
      console.warn(`[Rooms] Failed to load ${path}, starting empty:`, err);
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
    if (this.store.onChange) this.store.onChange = undefined;
  }

  private schedule(): void {
    if (!this.enabled || this.timer) return;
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
      // 0600: room messages can carry anything a prompt can, secrets included.
      // `mode` applies only when the file is created, and the rename makes every
      // write a fresh file, so the final file is always 0600.
      rmSync(tmpPath, { force: true });
      writeFileSync(tmpPath, JSON.stringify(this.store.snapshot()), { mode: 0o600 });
      renameSync(tmpPath, path);
    } catch (err) {
      console.warn(`[Rooms] Failed to persist ${path}:`, err);
    }
  }
}
