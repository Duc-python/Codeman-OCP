/**
 * @fileoverview Attention feed: the one persisted log of "something wants a human".
 *
 * The dashboard already had several alert surfaces (tab colours, the Approvals
 * Inbox, the phone overview's NEEDS YOU, web push and webhooks), but each of them
 * lived only in memory or only in the browser: a reload could drop the history,
 * and the bell could not say what happened while the user was away. This store is
 * the durable record those surfaces share:
 *
 * - Items are written by the same events that already push (`server.ts`
 *   sends one here before the push fan-out), by auto-reports landing in a lead's
 *   inbox (`web/routes/inbox-routes.ts`), and by the task layer later.
 * - Read and snooze state live HERE, not in localStorage, so every device agrees
 *   and a server restart keeps the unread count.
 * - Summaries are caller-written one-liners, sanitized again on the way in. They
 *   never carry terminal output, prompts, paths or secrets: a push payload has the
 *   same budget.
 * - Bounded: MAX_ATTENTION_ITEMS newest entries, 30 days. Pruning drops the oldest
 *   read items first, so the history cannot push today's alert out of the file.
 *
 * Persistence is deliberately NOT opt-in (core invariant: task state, attention
 * items and room messages survive a restart). `AttentionPersistence` writes the
 * snapshot 0600 through tmp + rename under the data dir; this module stays pure
 * and synchronous so routes and tests can drive it without a server.
 *
 * @module web/attention
 */

import { randomUUID } from 'node:crypto';

/** Every kind the feed knows. `error` is the catch-all for a failed session. */
export const ATTENTION_KINDS = [
  'approval',
  'question',
  'review',
  'failed-check',
  'report',
  'rate-limit',
  'share',
  'error',
] as const;

export type AttentionKind = (typeof ATTENTION_KINDS)[number];

export interface AttentionItem {
  id: string;
  kind: AttentionKind;
  /** One line a person can scan, e.g. "Permission requested". */
  title: string;
  /** Optional one-liner, already sanitized; never terminal text. */
  summary?: string;
  sessionId?: string;
  sessionName?: string;
  /** Wave 7 task layer: set when the item belongs to a task. */
  taskId?: string;
  /** Session owner for multi-user filtering, stamped when the item is written. */
  owner?: string;
  /** Dashboard fragment, e.g. `#session=<id>`; never an absolute URL. */
  deepLink?: string;
  createdAt: number;
  readAt?: number;
  snoozedUntil?: number;
}

export interface AttentionNoteInput {
  kind: AttentionKind;
  title: string;
  summary?: string;
  sessionId?: string;
  sessionName?: string;
  taskId?: string;
  owner?: string;
  deepLink?: string;
  /**
   * Coalesce an edge-triggered producer (a crash loop, a repeated idle prompt)
   * into one unread item. Same key + still unread + younger than `dedupeMs`
   * returns the existing item instead of appending a twin. Approval events are
   * deliberately NOT deduped: a second permission prompt is a second decision.
   */
  dedupeKey?: string;
  dedupeMs?: number;
}

/** Newest entries kept, read or unread. */
export const MAX_ATTENTION_ITEMS = 500;
/** History window; older entries are pruned on write and on boot. */
export const ATTENTION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** A snooze is bounded so a forgotten item cannot disappear for months. */
export const MAX_SNOOZE_MINUTES = 7 * 24 * 60;
/** Sanitized lengths; the push budget is the same order. */
export const ATTENTION_TITLE_MAX = 120;
export const ATTENTION_SUMMARY_MAX = 240;
/** Task ids are `tsk_` + 16 hex; the same bound as the other id fields. */
export const ATTENTION_TASK_ID_MAX = 128;

/** Strip control characters/bidi overrides, collapse whitespace, cap the length. */
export function sanitizeAttentionText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  const cleaned = value
    // eslint-disable-next-line no-control-regex -- the control range is exactly what we strip
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Array.from counts code points, so an emoji is never cut in half.
  const chars = Array.from(cleaned);
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}…` : cleaned;
}

function isAttentionKind(value: unknown): value is AttentionKind {
  return typeof value === 'string' && (ATTENTION_KINDS as readonly string[]).includes(value);
}

/** Narrow one parsed entry; anything malformed is dropped rather than repaired. */
function parseItem(value: unknown): AttentionItem | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (typeof v.id !== 'string' || !v.id) return null;
  if (!isAttentionKind(v.kind)) return null;
  if (typeof v.createdAt !== 'number' || !Number.isFinite(v.createdAt) || v.createdAt <= 0) return null;
  const title = sanitizeAttentionText(v.title, ATTENTION_TITLE_MAX);
  if (!title) return null;
  const item: AttentionItem = { id: v.id, kind: v.kind, title, createdAt: v.createdAt };
  const summary = sanitizeAttentionText(v.summary, ATTENTION_SUMMARY_MAX);
  if (summary) item.summary = summary;
  for (const key of ['sessionId', 'sessionName', 'taskId', 'owner', 'deepLink'] as const) {
    if (typeof v[key] === 'string' && v[key]) {
      item[key] = sanitizeAttentionText(
        v[key],
        key === 'deepLink' ? 512 : key === 'taskId' ? ATTENTION_TASK_ID_MAX : 128
      );
    }
  }
  if (typeof v.readAt === 'number' && Number.isFinite(v.readAt) && v.readAt > 0) item.readAt = v.readAt;
  if (typeof v.snoozedUntil === 'number' && Number.isFinite(v.snoozedUntil) && v.snoozedUntil > 0) {
    item.snoozedUntil = v.snoozedUntil;
  }
  return item;
}

export interface AttentionListOptions {
  /** Include read and currently snoozed items (the history view). */
  includeAll?: boolean;
  limit?: number;
  now?: number;
  /** Only items stamped with this first-class task id (exact match). */
  taskId?: string;
}

export interface AttentionListResult {
  items: AttentionItem[];
  unread: number;
  snoozed: number;
  total: number;
}

/**
 * In-memory store + the persistence hooks. One process-wide instance is exported
 * below; tests construct their own to stay isolated.
 */
export class AttentionStore {
  private items: AttentionItem[] = [];
  /**
   * Producer-side coalescing keys → the item they opened. Kept outside the item
   * shape so a dedupe key can never reach an API response or the snapshot.
   */
  private readonly dedupe = new Map<string, { id: string; at: number }>();
  /** Called for every created or changed item; the server broadcasts from it. */
  onChange?: (item: AttentionItem, change: 'created' | 'updated') => void;

  /** Append (or coalesce) an item. Returns the stored item, or null when rejected. */
  note(input: AttentionNoteInput, now: number = Date.now()): AttentionItem | null {
    if (!isAttentionKind(input.kind)) return null;
    const title = sanitizeAttentionText(input.title, ATTENTION_TITLE_MAX);
    if (!title) return null;

    if (input.dedupeKey) {
      const prior = this.dedupe.get(input.dedupeKey);
      const window = Number.isFinite(input.dedupeMs) ? (input.dedupeMs as number) : 0;
      if (prior) {
        const existing = this.get(prior.id);
        if (existing && !existing.readAt && now - prior.at < window) return existing;
        this.dedupe.delete(input.dedupeKey);
      }
    }

    const item: AttentionItem = { id: randomUUID(), kind: input.kind, title, createdAt: now };
    const summary = sanitizeAttentionText(input.summary, ATTENTION_SUMMARY_MAX);
    if (summary) item.summary = summary;
    if (input.sessionId) item.sessionId = sanitizeAttentionText(input.sessionId, 128);
    if (input.sessionName) item.sessionName = sanitizeAttentionText(input.sessionName, 128);
    if (input.taskId) item.taskId = sanitizeAttentionText(input.taskId, ATTENTION_TASK_ID_MAX);
    if (input.owner) item.owner = sanitizeAttentionText(input.owner, 128);
    if (input.deepLink) item.deepLink = sanitizeAttentionText(input.deepLink, 512);

    this.items.unshift(item);
    if (input.dedupeKey) this.dedupe.set(input.dedupeKey, { id: item.id, at: now });
    this.prune(now);
    this.onChange?.(item, 'created');
    return item;
  }

  get(id: string): AttentionItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  /**
   * Newest first. The default view is the actionable one: unread or read items
   * that are not snoozed. `includeAll` is the history drawer (read + snoozed).
   */
  list(options: AttentionListOptions = {}): AttentionListResult {
    const now = options.now ?? Date.now();
    const limit = Math.max(1, Math.min(MAX_ATTENTION_ITEMS, options.limit ?? 50));
    // The task filter scopes every count too: a task's strip must not inherit the
    // feed-wide unread/snoozed/total numbers.
    const scoped =
      options.taskId === undefined ? this.items : this.items.filter((item) => item.taskId === options.taskId);
    let snoozed = 0;
    const visible: AttentionItem[] = [];
    for (const item of scoped) {
      const isSnoozed = !!item.snoozedUntil && item.snoozedUntil > now;
      if (isSnoozed) snoozed++;
      if (!options.includeAll && isSnoozed) continue;
      visible.push(item);
    }
    const unread = scoped.filter((item) => !item.readAt && !(item.snoozedUntil && item.snoozedUntil > now)).length;
    return { items: visible.slice(0, limit), unread, snoozed, total: scoped.length };
  }

  /** Mark one item read. Returns the item, or null for an unknown id. */
  markRead(id: string, now: number = Date.now()): AttentionItem | null {
    const item = this.get(id);
    if (!item) return null;
    if (!item.readAt) {
      item.readAt = now;
      this.onChange?.(item, 'updated');
    }
    return item;
  }

  /** Mark every unread, non-snoozed item read. Returns how many changed. */
  markAllRead(now: number = Date.now()): number {
    let changed = 0;
    for (const item of this.items) {
      if (item.readAt || (item.snoozedUntil && item.snoozedUntil > now)) continue;
      item.readAt = now;
      changed++;
      this.onChange?.(item, 'updated');
    }
    return changed;
  }

  /** Hide an item until `now + minutes`. Clamped to [1, MAX_SNOOZE_MINUTES]. */
  snooze(id: string, minutes: number, now: number = Date.now()): AttentionItem | null {
    const item = this.get(id);
    if (!item) return null;
    const bounded = Math.min(MAX_SNOOZE_MINUTES, Math.max(1, Math.round(minutes)));
    item.snoozedUntil = now + bounded * 60 * 1000;
    this.onChange?.(item, 'updated');
    return item;
  }

  /** Drop an item entirely (the task layer may remove a task's items). */
  remove(id: string): boolean {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.items.splice(index, 1);
    for (const [key, entry] of this.dedupe) if (entry.id === id) this.dedupe.delete(key);
    return true;
  }

  /**
   * Retention + cap. The cap evicts read items before unread ones, so a flood of
   * history can never hide something a person still has to answer.
   */
  prune(now: number = Date.now()): number {
    let removed = 0;
    const cutoff = now - ATTENTION_RETENTION_MS;
    this.items = this.items.filter((item) => {
      const drop = item.createdAt < cutoff;
      if (drop) removed++;
      return !drop;
    });
    if (this.items.length > MAX_ATTENTION_ITEMS) {
      // Keep unread first, then newest; evict the rest.
      const keep = new Set(
        [...this.items]
          .sort((a, b) => {
            const aUnread = a.readAt ? 0 : 1;
            const bUnread = b.readAt ? 0 : 1;
            if (aUnread !== bUnread) return bUnread - aUnread;
            return b.createdAt - a.createdAt;
          })
          .slice(0, MAX_ATTENTION_ITEMS)
          .map((item) => item.id)
      );
      const before = this.items.length;
      this.items = this.items.filter((item) => keep.has(item.id));
      removed += before - this.items.length;
    }
    return removed;
  }

  /** Serialized form for the persistence layer. */
  snapshot(): { version: 1; items: AttentionItem[] } {
    return { version: 1, items: this.items.map((item) => ({ ...item })) };
  }

  /** Replace the store from a snapshot, dropping malformed/expired entries. */
  restore(data: unknown, now: number = Date.now()): number {
    const source =
      data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)
        ? ((data as { items: unknown[] }).items as unknown[])
        : [];
    const restored: AttentionItem[] = [];
    const seen = new Set<string>();
    for (const raw of source) {
      const item = parseItem(raw);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      restored.push(item);
    }
    restored.sort((a, b) => b.createdAt - a.createdAt);
    this.items = restored;
    this.dedupe.clear();
    this.prune(now);
    return this.items.length;
  }

  /** Test/boot hook: forget everything (persistence is not touched). */
  reset(): void {
    this.items = [];
    this.dedupe.clear();
  }

  /** Item count (tests/diagnostics). */
  size(): number {
    return this.items.length;
  }
}

/** Process-wide store the server and routes share. */
export const attentionStore = new AttentionStore();
