/**
 * @fileoverview The install-wide `opencodeOnly` switch, readable from synchronous
 * schema validation.
 *
 * `sessionModeSchema()` runs inside `parseBody()` and therefore cannot await a
 * settings read. The flag is cached here instead: it is seeded from
 * `settings.json` on first use and updated by `PUT /api/settings`, so a toggle
 * applies to the next request without a restart. A hand-edited settings file is
 * picked up on the next server start (or the next successful PUT).
 *
 * The switch restricts AGENT launches. `shell` stays allowed because Codeman's
 * own tooling (cron jobs, the plan orchestrator's housekeeping, the CLI) creates
 * shell sessions internally; refusing it would break the install, not harden it.
 *
 * @module opencode-only
 */

import { readFileSync } from 'node:fs';
import { dataPath } from './config/instance.js';

let cached: boolean | null = null;

function readFromDisk(): boolean {
  try {
    const parsed = JSON.parse(readFileSync(dataPath('settings.json'), 'utf-8')) as {
      opencodeOnly?: unknown;
    };
    return parsed.opencodeOnly === true;
  } catch {
    return false;
  }
}

/** True when only `opencode` (and the internal `shell`) may be launched. */
export function isOpenCodeOnly(): boolean {
  if (cached === null) cached = readFromDisk();
  return cached;
}

/**
 * The mode a create/quick-start request gets when it omits `mode`. On an
 * OpenCode-only install that must be `opencode`, or the API would refuse the
 * default it just supplied.
 */
export function defaultAgentMode(): 'opencode' | 'claude' {
  return isOpenCodeOnly() ? 'opencode' : 'claude';
}

/** Apply a settings save (or a test override) without waiting for a restart. */
export function setOpenCodeOnly(enabled: boolean): void {
  cached = enabled;
}

/** Drop the cache so the next read re-reads `settings.json`. */
export function resetOpenCodeOnlyCache(): void {
  cached = null;
}
