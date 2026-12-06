/**
 * @fileoverview Attention feed UI: one drawer for reports, questions, errors and
 * approvals, opened from the header bell (desktop) or the home-screen activity
 * button (phone).
 *
 * Backend: `src/web/attention.ts` + `src/web/routes/attention-routes.ts`. The
 * drawer is deliberately NOT the Approvals Inbox: approvals answer a live prompt,
 * attention is the durable "what happened while I was away" log, with read and
 * snooze state persisted server-side so every device agrees and a restart keeps
 * the count. Items link back to their session (`#session=<id>` equivalent through
 * `selectSession`), never to terminal text: the summary is a caller-written line.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (CodemanApp class, this.sessions, selectSession)
 * @dependency constants.js (escapeHtml)
 * @dependency api-client.js at runtime (this._apiJson)
 * @loadorder 11.7 of 18, after approvals-ui.js, before reboot-restore-ui.js
 */

Object.assign(CodemanApp.prototype, {
  /** True while the drawer is open (kept in memory; no localStorage deep-link state). */
  isAttentionDrawerOpen() {
    return !!document.getElementById('attentionDrawer')?.classList.contains('open');
  },

  /**
   * Seed from the server on every page load AND SSE reconnect. Items live in
   * `this.attentionItems` (Map id → item) so an update can patch one card.
   */
  async seedAttention() {
    if (!(this.attentionItems instanceof Map)) this.attentionItems = new Map();
    await this._refreshAttention();
  },

  async _refreshAttention() {
    if (this._attentionRefreshInFlight) {
      this._attentionRefreshQueued = true;
      return;
    }
    this._attentionRefreshInFlight = true;
    try {
      const data = await this._apiJson('/api/attention?all=1&limit=100');
      const items = data?.items || [];
      this.attentionItems = new Map(items.map((item) => [item.id, item]));
      this.attentionUnread = Number(data?.unread) || 0;
      this.attentionSnoozed = Number(data?.snoozed) || 0;
    } catch (err) {
      // A failed refresh must not clear the bell: keep the last known state.
      console.error('Failed to load attention feed:', err);
    } finally {
      this._attentionRefreshInFlight = false;
      this.renderAttention();
      if (this._attentionRefreshQueued) {
        this._attentionRefreshQueued = false;
        void this._refreshAttention();
      }
    }
  },

  // ─── SSE (app.js SSE_EVENTS map routes here) ─────────────────

  _onAttentionItem(item) {
    if (!item || !item.id) return;
    this._attentionUpsert(item);
    this._onTaskAttentionEvent?.(item);
    // New items also change the unread count, which the event alone cannot know
    // (another device may have read it already); one cheap refresh settles it.
    void this._refreshAttention();
  },

  _onAttentionUpdated(item) {
    if (!item || !item.id) return;
    this._attentionUpsert(item);
    this._onTaskAttentionEvent?.(item);
    this.renderAttention();
  },

  _attentionUpsert(item) {
    if (!(this.attentionItems instanceof Map)) this.attentionItems = new Map();
    this.attentionItems.set(item.id, item);
    let unread = 0;
    for (const candidate of this.attentionItems.values()) {
      if (!candidate.readAt && !(candidate.snoozedUntil && candidate.snoozedUntil > Date.now())) unread++;
    }
    this.attentionUnread = unread;
  },

  // ─── Drawer ──────────────────────────────────────────────────

  toggleAttentionDrawer() {
    if (this.isAttentionDrawerOpen()) this.closeAttentionDrawer();
    else this.openAttentionDrawer();
  },

  openAttentionDrawer() {
    const drawer = document.getElementById('attentionDrawer');
    if (!drawer) return;
    drawer.classList.add('open');
    document.getElementById('attentionBtn')?.setAttribute('aria-expanded', 'true');
    this.renderAttention();
  },

  closeAttentionDrawer() {
    document.getElementById('attentionDrawer')?.classList.remove('open');
    document.getElementById('attentionBtn')?.setAttribute('aria-expanded', 'false');
  },

  async openAttentionItem(id) {
    const item = this.attentionItems?.get?.(id);
    if (!item) return;
    void this.markAttentionRead(id, true);
    if (item.taskId) {
      // A task item opens the task, not the session: Wave 8 stamps the id on
      // every session-derived item. The session is only the fallback when the
      // task has been pruned since the item was written.
      this.closeAttentionDrawer();
      await this.openTasks?.();
      await this.selectTask?.(item.taskId);
      if (this.workspaceTaskDetail?.id === item.taskId) return;
      // Do not leave the empty Tasks pane over the session we fall back to.
      this.closeTasks?.();
      // A session-less task item must not claim its session is gone.
      if (!item.sessionId) return;
      if (this.sessions?.has?.(item.sessionId)) {
        this.selectSession(item.sessionId);
      } else {
        this.showToast('That session is no longer available', 'warning');
      }
      return;
    }
    if (item.sessionId && this.sessions?.has?.(item.sessionId)) {
      this.closeAttentionDrawer();
      this.selectSession(item.sessionId);
    } else {
      this.showToast('That session is no longer available', 'warning');
    }
  },

  async markAttentionRead(id, silent = false) {
    const item = this.attentionItems?.get?.(id);
    try {
      await this._apiJson(`/api/attention/${encodeURIComponent(id)}/read`, { method: 'POST', body: {} });
      if (item) {
        item.readAt = Date.now();
        this._attentionUpsert(item);
        this.renderAttention();
      }
    } catch (err) {
      if (!silent) this.showToast('Could not mark the item read', 'error');
      console.error('Failed to mark attention item read:', err);
    }
  },

  async markAllAttentionRead(silent = false) {
    try {
      await this._apiJson('/api/attention/read-all', { method: 'POST', body: {} });
      const now = Date.now();
      for (const item of this.attentionItems?.values?.() || []) {
        if (!item.readAt) item.readAt = now;
      }
      this.attentionUnread = 0;
      this.renderAttention();
    } catch (err) {
      if (!silent) this.showToast('Could not mark items read', 'error');
      console.error('Failed to mark all attention items read:', err);
    }
  },

  async snoozeAttention(id, minutes) {
    try {
      const data = await this._apiJson(`/api/attention/${encodeURIComponent(id)}/snooze`, {
        method: 'POST',
        body: { minutes },
      });
      const item = this.attentionItems?.get?.(id);
      if (item) {
        item.snoozedUntil = data?.snoozedUntil || Date.now() + minutes * 60 * 1000;
        this._attentionUpsert(item);
        this.renderAttention();
      }
      this.showToast(`Snoozed for ${minutes >= 60 ? `${Math.round(minutes / 60)}h` : `${minutes}m`}`, 'success');
    } catch (err) {
      this.showToast('Could not snooze the item', 'error');
      console.error('Failed to snooze attention item:', err);
    }
  },

  // ─── Rendering ───────────────────────────────────────────────

  renderAttention() {
    const button = document.getElementById('attentionBtn');
    const badge = document.getElementById('attentionBadge');
    const unread = Number(this.attentionUnread) || 0;
    const items = this._attentionSortedItems();
    if (button) {
      // Same marker-class pattern as the approvals bell: hidden until something
      // is unread, or while the drawer is open (the list itself is the surface).
      const visible = unread > 0 || this.isAttentionDrawerOpen();
      button.classList.toggle('btn-attention--hidden', !visible);
      button.title = unread > 0 ? `Attention: ${unread} waiting on you` : 'Attention feed';
    }
    if (badge) {
      badge.textContent = String(unread);
      badge.style.display = unread > 0 ? '' : 'none';
    }
    // The phone home header shows the same count (mobile-overview.js).
    if (typeof this.renderSessionTabs === 'function') this.renderSessionTabs?.();
    const list = document.getElementById('attentionList');
    if (!list || !this.isAttentionDrawerOpen()) return;
    if (items.length === 0) {
      list.innerHTML = '<div class="attention-empty">Nothing waiting on you. Reports and questions land here.</div>';
      return;
    }
    const now = Date.now();
    const needs = items.filter((item) => !item.readAt && !(item.snoozedUntil && item.snoozedUntil > now));
    const earlier = items.filter((item) => item.readAt || (item.snoozedUntil && item.snoozedUntil > now));
    let html = '';
    if (needs.length) {
      html += `<div class="attention-group-label">Needs you <span>${needs.length}</span></div>`;
      html += needs.map((item) => this._attentionCardHtml(item)).join('');
    }
    if (earlier.length) {
      html += `<div class="attention-group-label">Earlier</div>`;
      html += earlier.map((item) => this._attentionCardHtml(item)).join('');
    }
    list.innerHTML = html;
  },

  _attentionSortedItems() {
    const items = [...(this.attentionItems?.values?.() || [])];
    // Newest first; unread before read within the same day.
    items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return items;
  },

  _attentionKindLabel(kind) {
    switch (kind) {
      case 'approval':
        return 'Approval';
      case 'question':
        return 'Question';
      case 'review':
        return 'Review';
      case 'failed-check':
        return 'Check failed';
      case 'report':
        return 'Report';
      case 'rate-limit':
        return 'Rate limit';
      case 'share':
        return 'Share';
      case 'error':
        return 'Error';
      default:
        return 'Update';
    }
  },

  _attentionCardHtml(item) {
    const id = escapeHtml(item.id);
    const now = Date.now();
    const snoozed = !!item.snoozedUntil && item.snoozedUntil > now;
    const unread = !item.readAt && !snoozed;
    const kind = String(item.kind || 'update');
    const snoozeLabel = snoozed
      ? `Snoozed until ${new Date(item.snoozedUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
      : '';
    return (
      `<div class="attention-card attention-kind-${escapeHtml(kind)}${unread ? ' unread' : ''}" data-attention-id="${id}">` +
      `<div class="attention-card-head">` +
      `<span class="attention-kind-badge">${this._attentionKindLabel(kind)}</span>` +
      (item.sessionName
        ? `<span class="attention-session" data-i18n-skip>${escapeHtml(item.sessionName)}</span>`
        : '') +
      `<span class="attention-age" data-i18n-skip>${this._attentionAge(item.createdAt)}</span>` +
      `</div>` +
      `<div class="attention-card-title">${escapeHtml(item.title || '')}</div>` +
      (item.summary ? `<div class="attention-card-summary" data-i18n-skip>${escapeHtml(item.summary)}</div>` : '') +
      (snoozed ? `<div class="attention-snoozed" data-i18n-skip>${escapeHtml(snoozeLabel)}</div>` : '') +
      `<div class="attention-card-actions">` +
      (item.sessionId || item.taskId
        ? `<button class="attention-link" onclick="app.openAttentionItem('${id}')">${
            item.taskId ? 'Open task' : 'Open session'
          }</button>`
        : '') +
      (unread ? `<button class="attention-link" onclick="app.markAttentionRead('${id}')">Mark read</button>` : '') +
      (unread
        ? `<button class="attention-link" onclick="app.snoozeAttention('${id}',60)" title="Hide for an hour">Snooze 1h</button>`
        : '') +
      `</div>` +
      `</div>`
    );
  },

  _attentionAge(createdAt) {
    const s = Math.max(0, Math.floor((Date.now() - Number(createdAt || 0)) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return `${Math.floor(s / 86400)}d`;
  },
});
