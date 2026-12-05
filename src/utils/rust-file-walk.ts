/**
 * @fileoverview Optional Rust file-search walk (wave-2).
 *
 * The Rust walk mirrors the Files-panel BFS in `file-routes.ts`: same caps,
 * exclusions, hidden handling and per-directory round-robin. Collation is the
 * one thing Rust cannot take from V8: each folder is sorted with an ICU4X
 * collator built from the same locale `Intl.Collator().resolvedOptions().locale`
 * reports, so the order (and therefore the subset a cap keeps) matches the JS
 * `localeCompare` sort exactly.
 *
 * Every failure returns `null`; the route keeps its existing JS walk as the
 * fallback. The shared activation rule in `rust-core.ts` auto-enables this when
 * a binary is staged and executable, and `CODEMAN_RUST_CORE=0` keeps the JS
 * path untouched.
 *
 * @module utils/rust-file-walk
 */

import { runRustCoreJob, rustCoreEnabled } from './rust-core.js';

export type RustFileWalkMatchType = 'file' | 'directory';

export interface RustFileWalkMatch {
  name: string;
  path: string;
  type: RustFileWalkMatchType;
  size?: number;
  extension?: string;
}

export interface RustFileWalkResult {
  matches: RustFileWalkMatch[];
  totalFiles: number;
  totalDirectories: number;
  truncated: boolean;
  matchCount: number;
}

export interface RustFileWalkRequest {
  root: string;
  displayRoot: string;
  query: string;
  maxDepth: number;
  maxFiles: number;
  maxMatches: number;
  includeHidden: boolean;
  excludeDirs: string[];
}

export interface RustFileWalkOptions {
  timeoutMs?: number;
}

let cachedLocale: string | null = null;

/**
 * The locale Node's bare `localeCompare()` resolves to. Passing the same value
 * to ICU4X is what makes the two sort orders identical; it is cached because
 * the process locale cannot change without restarting Node.
 */
export function rustCollationLocale(): string {
  if (cachedLocale === null) {
    try {
      cachedLocale = new Intl.Collator().resolvedOptions().locale || 'en-US';
    } catch {
      cachedLocale = 'en-US';
    }
  }
  return cachedLocale;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function validMatch(value: unknown): value is RustFileWalkMatch {
  if (!value || typeof value !== 'object') return false;
  const match = value as Record<string, unknown>;
  if (typeof match.name !== 'string' || typeof match.path !== 'string') return false;
  if (match.type !== 'file' && match.type !== 'directory') return false;
  if (match.size !== undefined && !isFiniteNonNegative(match.size)) return false;
  if (match.extension !== undefined && typeof match.extension !== 'string') return false;
  return true;
}

/**
 * Run one `file_search` job. Returns `null` on any sidecar failure or on a
 * response that does not have the exact shape the route expects, so the
 * caller's JS walk runs instead.
 */
export async function searchFilesWithRust(
  request: RustFileWalkRequest,
  options: RustFileWalkOptions = {}
): Promise<RustFileWalkResult | null> {
  if (!rustCoreEnabled()) return null;

  const response = await runRustCoreJob(
    {
      op: 'file_search',
      root: request.root,
      display_root: request.displayRoot,
      query: request.query,
      max_depth: request.maxDepth,
      max_files: request.maxFiles,
      max_matches: request.maxMatches,
      include_hidden: request.includeHidden,
      exclude_dirs: request.excludeDirs,
      locale: rustCollationLocale(),
    },
    { timeoutMs: options.timeoutMs ?? 20_000 }
  );
  if (!response) return null;

  const matches = response.matches;
  if (!Array.isArray(matches) || !matches.every(validMatch)) return null;
  if (
    !isFiniteNonNegative(response.totalFiles) ||
    !isFiniteNonNegative(response.totalDirectories) ||
    !isFiniteNonNegative(response.matchCount) ||
    typeof response.truncated !== 'boolean' ||
    response.matchCount !== matches.length
  ) {
    return null;
  }

  return {
    // Rebuild in the exact property order the JS walk pushes. serde sorts JSON
    // object keys, and the route's response is compared byte-for-byte.
    matches: matches.map((match) => ({
      name: match.name,
      path: match.path,
      type: match.type,
      ...(match.size !== undefined && { size: match.size }),
      ...(match.extension !== undefined && { extension: match.extension }),
    })),
    totalFiles: response.totalFiles,
    totalDirectories: response.totalDirectories,
    truncated: response.truncated,
    matchCount: response.matchCount,
  };
}
