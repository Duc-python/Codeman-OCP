/**
 * @fileoverview Attention feed routes (see web/attention.ts).
 *
 * - `GET  /api/attention[?all=1&limit=N]`: the caller's items, newest first,
 *   with unread + snoozed counts. Ownership-scoped in multi-user mode.
 * - `POST /api/attention/:id/read`: mark one item read on every device.
 * - `POST /api/attention/read-all`: mark everything the caller can see read.
 * - `POST /api/attention/:id/snooze`: hide it for N minutes (1 .. 7 days).
 *
 * The list also performs the one lazy sweep this feed needs: an unread
 * approval/question item whose session no longer has a pending approval (answered
 * in the terminal, dismissed, or the session ended) is marked read, so a bell
 * cannot keep counting a dialog that is gone. A 30-second grace period covers the
 * write ordering (push is fanned out around the same moment the approval item is
 * opened) and keeps a brand-new prompt from being swept before it lands.
 *
 * @module web/routes/attention-routes
 */

import { FastifyInstance } from 'fastify';
import { ApiErrorCode, createErrorResponse } from '../../types.js';
import { AttentionSnoozeSchema } from '../schemas.js';
import { canAccessOwned, getAuthUser, parseBody } from '../route-helpers.js';
import {
  attentionStore,
  ATTENTION_TASK_ID_MAX,
  MAX_ATTENTION_ITEMS,
  sanitizeAttentionText,
  type AttentionItem,
  type AttentionStore,
} from '../attention.js';
import { approvalInbox } from '../approval-inbox.js';

/** How long a brand-new prompt is left alone by the stale-approval sweep. */
const STALE_APPROVAL_GRACE_MS = 30_000;

function accessible(user: ReturnType<typeof getAuthUser>, item: AttentionItem): boolean {
  return canAccessOwned(user, item.owner);
}

/**
 * Mark read the approval/question items whose dialog is no longer pending. Only
 * items that CAN be stale are candidates; reports/errors are history and keep
 * their unread state until the person reads them.
 */
function sweepResolvedApprovals(store: AttentionStore, now: number): number {
  let changed = 0;
  const { items } = store.list({ includeAll: true, limit: MAX_ATTENTION_ITEMS, now });
  for (const item of items) {
    if (item.readAt || (item.snoozedUntil && item.snoozedUntil > now)) continue;
    if (item.kind !== 'approval' && item.kind !== 'question') continue;
    if (!item.sessionId) continue;
    if (now - item.createdAt < STALE_APPROVAL_GRACE_MS) continue;
    if (approvalInbox.getForSession(item.sessionId)) continue;
    store.markRead(item.id, now);
    changed++;
  }
  return changed;
}

export function registerAttentionRoutes(app: FastifyInstance): void {
  app.get<{ Querystring: { all?: string; limit?: string; taskId?: string } }>('/api/attention', async (req) => {
    const user = getAuthUser(req);
    const now = Date.now();
    sweepResolvedApprovals(attentionStore, now);
    const parsedLimit = Number(req.query.limit);
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(MAX_ATTENTION_ITEMS, Math.floor(parsedLimit)))
      : 50;
    // A taskId narrows the feed to one task. Sanitized/bounded like the stored field; a present
    // but invalid value (empty, overlong, repeated) matches nothing rather than silently
    // listing every task, and is never a 400.
    const taskId =
      req.query.taskId === undefined ? undefined : sanitizeAttentionText(req.query.taskId, ATTENTION_TASK_ID_MAX);
    const taskFilter = taskId === undefined ? {} : { taskId };
    const result = attentionStore.list({
      includeAll: req.query.all === '1' || req.query.all === 'true',
      limit,
      now,
      ...taskFilter,
    });
    const items = result.items.filter((item) => accessible(user, item));
    // Counts must describe the SAME set the caller can see, not the raw store.
    const all = attentionStore.list({ includeAll: true, limit: MAX_ATTENTION_ITEMS, now, ...taskFilter });
    const visibleAll = all.items.filter((item) => accessible(user, item));
    const unread = visibleAll.filter((item) => !item.readAt && !(item.snoozedUntil && item.snoozedUntil > now)).length;
    const snoozed = visibleAll.filter((item) => item.snoozedUntil && item.snoozedUntil > now).length;
    return { success: true, data: { items, unread, snoozed, total: visibleAll.length } };
  });

  app.post<{ Params: { id: string } }>('/api/attention/:id/read', async (req) => {
    const user = getAuthUser(req);
    const item = attentionStore.get(req.params.id);
    if (!item || !accessible(user, item)) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Attention item not found');
    }
    const updated = attentionStore.markRead(item.id);
    return { success: true, data: { id: item.id, readAt: updated?.readAt ?? Date.now() } };
  });

  app.post('/api/attention/read-all', async (req) => {
    const user = getAuthUser(req);
    const now = Date.now();
    let changed = 0;
    const { items } = attentionStore.list({ includeAll: true, limit: MAX_ATTENTION_ITEMS, now });
    for (const item of items) {
      if (item.readAt || !accessible(user, item)) continue;
      if (attentionStore.markRead(item.id, now)) changed++;
    }
    return { success: true, data: { read: changed } };
  });

  app.post<{ Params: { id: string } }>('/api/attention/:id/snooze', async (req) => {
    const body = parseBody(AttentionSnoozeSchema, req.body);
    const user = getAuthUser(req);
    const item = attentionStore.get(req.params.id);
    if (!item || !accessible(user, item)) {
      return createErrorResponse(ApiErrorCode.NOT_FOUND, 'Attention item not found');
    }
    const updated = attentionStore.snooze(item.id, body.minutes);
    return {
      success: true,
      data: { id: item.id, snoozedUntil: updated?.snoozedUntil ?? null },
    };
  });
}
