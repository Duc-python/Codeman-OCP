/**
 * @fileoverview Best-effort snapshot of AutoReportService's per-session response
 * hashes, so a server restart does not post the same finished turn again.
 *
 * The hash is not a secret, but the file lives with the other state in the data dir
 * and is written 0600 through tmp + rename. A missing, unreadable or corrupt file is
 * an empty map: auto-report must never fail a boot, and nothing reads the file per idle
 * transition. The map is bounded to {@link MAX_AUTO_REPORT_HASHES} (oldest dropped);
 * the boot prune in `finalizeRestoredState` drops sessions that did not come back.
 *
 * @module web/agent-auto-report-persistence
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { dataPath } from '../config/instance.js';
import { MAX_AUTO_REPORT_HASHES } from './agent-auto-report.js';

/** SHA-256 hex; anything else in the file is ignored as corrupt. */
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export class AutoReportPersistence {
  constructor(private readonly filePath: () => string = () => dataPath('agent-auto-report.json')) {}

  /** Load the map; missing/corrupt is empty, and more than the cap keeps the newest. */
  load(): Map<string, string> {
    const map = new Map<string, string>();
    const path = this.filePath();
    if (!existsSync(path)) return map;
    try {
      const raw: unknown = JSON.parse(readFileSync(path, 'utf-8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        console.warn(`[AutoReport] Ignoring ${path}: not a hash map`);
        return map;
      }
      for (const [sessionId, hash] of Object.entries(raw)) {
        if (sessionId.length > 0 && typeof hash === 'string' && HASH_PATTERN.test(hash)) {
          map.set(sessionId, hash);
        }
      }
      while (map.size > MAX_AUTO_REPORT_HASHES) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
      return map;
    } catch (err) {
      console.warn(`[AutoReport] Failed to load ${path}, starting empty:`, err);
      return map;
    }
  }

  /** Atomic best-effort write; a failed write never reaches the idle path. */
  save(hashes: ReadonlyMap<string, string>): void {
    const path = this.filePath();
    const tmpPath = `${path}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      // 0600 like the other agent state. `mode` applies only when the file is created,
      // and the rename makes every write a fresh file, so the final file is always 0600.
      rmSync(tmpPath, { force: true });
      // The service already caps its map; this keeps a direct caller from writing more.
      const entries = [...hashes].slice(-MAX_AUTO_REPORT_HASHES);
      writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
      renameSync(tmpPath, path);
    } catch (err) {
      console.warn(`[AutoReport] Failed to persist ${path}:`, err);
    }
  }
}
