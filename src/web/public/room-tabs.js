/**
 * @fileoverview Room tabs: a room's conversation as a first-class tab on the
 * main strip, beside sessions and web tabs.
 *
 * The Workspace modal stays the room LIST and creation surface (rooms-ui.js);
 * clicking a row calls openRoomTab(). One tab per open room, all kept mounted as
 * per-device state (`codeman-room-tabs` stores only `{id, name}` pairs), and one
 * `#roomTabPanel` paints only the active room. Switching stashes each composer
 * draft in memory, so a half-written post survives a look at another room.
 *
 * The stage is exclusive like a web tab: `.main.room-active` hides the terminal,
 * split, tile grid and webview layer, and selecting a session or web tab leaves
 * room mode. No room ref is sent to the server tab-layout API; nothing here is
 * persisted server-side.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (CodemanApp class, this.sessions, tab render/activate hooks)
 * @dependency rooms-ui.js (detail markup, drafts, actions, SSE refresh)
 * @dependency constants.js (escapeHtml)
 * @dependency api-client.js at runtime (this._apiJson)
 * @loadorder 12.0 of 18, after rooms-ui.js
 */

const ROOM_TABS_STORAGE_KEY = 'codeman-room-tabs';

Object.assign(CodemanApp.prototype, {
  /**
   * Restore the per-device open-room list. Only `{id, name}` is read/written;
   * room data is fetched lazily, and one the server no longer returns is dropped
   * quietly (deleted, or no longer visible to this owner).
   */
  async initRoomTabs() {
    this.roomTabOrder = [];
    this.roomTabs = new Map();
    this.roomTabDrafts = new Map();
    this.activeRoomId = null;
    this._roomTabStale = new Set();
    this._roomTabLoaded = new Set();

    let saved = [];
    try {
      saved = JSON.parse(localStorage.getItem(ROOM_TABS_STORAGE_KEY) || '[]');
    } catch {
      saved = [];
    }
    const seen = new Set();
    for (const entry of Array.isArray(saved) ? saved : []) {
      const id = typeof entry === 'string' ? entry : entry?.id;
      if (typeof id !== 'string' || !id || seen.has(id)) continue;
      seen.add(id);
      const name = typeof entry?.name === 'string' && entry.name ? entry.name : id.slice(0, 8);
      this.roomTabOrder.push(id);
      this.roomTabs.set(id, { id, name });
    }
    this.renderSessionTabs?.();
    await this._restoreRoomTabs();
  },

  _ensureRoomTabsState() {
    this.roomTabOrder ||= [];
    this.roomTabs ||= new Map();
    this.roomTabDrafts ||= new Map();
    this._roomTabStale ||= new Set();
    this._roomTabLoaded ||= new Set();
  },

  async _restoreRoomTabs() {
    this._ensureRoomTabsState();
    let dropped = false;
    for (const id of [...this.roomTabOrder]) {
      const data = await this._fetchRoomTab(id);
      if (!data) {
        // A boot-time network hiccup is not a deleted room: keep the saved tab
        // unless the server explicitly says it is gone (404/403).
        if (await this._roomGone(id)) {
          this._removeRoomTab(id);
          dropped = true;
        }
      }
    }
    this._persistRoomTabs();
    if (dropped) this.renderSessionTabs?.();
  },

  /** Only ids and labels reach localStorage: never message text or a draft. */
  _persistRoomTabs() {
    try {
      const saved = (this.roomTabOrder || []).map((id) => ({
        id,
        name: String(this.roomTabs?.get(id)?.name || id.slice(0, 8)),
      }));
      localStorage.setItem(ROOM_TABS_STORAGE_KEY, JSON.stringify(saved));
    } catch {
      /* private mode / quota, open tabs are a convenience, never fatal */
    }
  },

  /**
   * Fetch one room under the caller's own ACL. A null/404 removes the tab; it
   * must never leave another owner's stale data on screen.
   */
  async _fetchRoomTab(id) {
    if (!id || typeof this._apiJson !== 'function') return null;
    this._ensureRoomTabsState();
    let data = null;
    try {
      data = await this._apiJson(`/api/rooms/${encodeURIComponent(id)}`);
    } catch {
      return null;
    }
    if (!data || data.id !== id) return null;
    this.roomTabs.set(id, data);
    this._roomTabLoaded.add(id);
    this._roomTabStale.delete(id);
    this._syncRoomTabStaleMarks();
    return data;
  },

  /**
   * Whether a failed fetch means the room is really gone. `_apiJson` returns
   * null for a network error and for a 404 alike; only the HTTP status can tell
   * them apart, and a reload without a server must not erase the saved tabs.
   * Without `_api` (unit harnesses) the historical drop behaviour stands.
   */
  async _roomGone(id) {
    if (typeof this._api !== 'function') return true;
    const res = await this._api(`/api/rooms/${encodeURIComponent(id)}`);
    return !!res && (res.status === 404 || res.status === 403);
  },

  /** Tab HTML for every open room, appended after sessions and web tabs. */
  renderRoomTabs(startIndex = 0) {
    if (!this.roomTabOrder?.length || !this.roomTabs) return '';
    const parts = [];
    let idx = startIndex;
    for (const id of this.roomTabOrder) {
      if (!this.roomTabs.has(id)) continue;
      parts.push(this.renderRoomTab(id, idx));
      idx++;
    }
    return parts.join('');
  },

  renderRoomTab(id, idx) {
    const room = this.roomTabs?.get?.(id);
    if (!room) return '';
    const isActive = id === this.activeRoomId;
    const stale = this._roomTabStale?.has(id);
    const name = String(room.name || id.slice(0, 8));
    const jsonId = escapeHtml(JSON.stringify(id));
    return `<div class="session-tab session-tab--room${isActive ? ' active' : ''}${
      stale ? ' room-tab-stale' : ''
    }" data-room-id="${escapeHtml(id)}"
          onclick="app.handleRoomTabClick(event, ${jsonId})"
          tabindex="0" role="tab" aria-selected="${isActive ? 'true' : 'false'}"
          aria-label="${escapeHtml(name)} room tab" title="${escapeHtml(name)}">
          ${idx < 9 ? '<span class="tab-number">' + (idx + 1) + '</span>' : ''}
          <span class="tab-room-icon" aria-hidden="true">${this._roomTabIcon()}</span>
          <span class="tab-info">
            <span class="tab-name-row">
              <span class="tab-name" data-i18n-skip>${escapeHtml(name)}</span>
            </span>
          </span>
          <span class="tab-actions"><span class="tab-close" onclick="event.stopPropagation(); app.closeRoomTab(${jsonId})" title="Close tab" aria-label="Close room tab" tabindex="0">&times;</span></span>
        </div>`;
  },

  /** Speech bubble: a room reads as a conversation, not a running agent. */
  _roomTabIcon() {
    return (
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" ' +
      'stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z"/>' +
      '<path d="M8 11h.01M12 11h.01M16 11h.01"/></svg>'
    );
  },

  handleRoomTabClick(event, id) {
    event?.preventDefault?.();
    return this.openRoomTab(id);
  },

  /** Mark exactly one room tab active; a room tab owns the highlight. */
  _updateActiveRoomTab() {
    const container = this.$?.('sessionTabs') || document.getElementById('sessionTabs');
    if (!container?.querySelectorAll) return;
    for (const tab of container.querySelectorAll('.session-tab[data-room-id]')) {
      tab.classList.toggle('active', tab.dataset.roomId === this.activeRoomId);
    }
    if (this.activeRoomId) {
      for (const tab of container.querySelectorAll('.session-tab[data-id], .session-tab[data-webview-id]')) {
        tab.classList.remove('active');
      }
    }
    this._syncTabTreeSelection?.(container);
    this._renderTabFocus?.();
  },

  _markRoomTabStale(id) {
    if (!id || this.activeRoomId === id) return;
    this._ensureRoomTabsState();
    this._roomTabStale.add(id);
    this._syncRoomTabStaleMarks();
  },

  _syncRoomTabStaleMarks() {
    const container = this.$?.('sessionTabs') || document.getElementById('sessionTabs');
    if (!container?.querySelectorAll) return;
    for (const tab of container.querySelectorAll('.session-tab[data-room-id]')) {
      tab.classList.toggle('room-tab-stale', this._roomTabStale?.has(tab.dataset.roomId));
    }
  },

  /**
   * Open (or focus) a room tab. A list row calls this; the modal closes because
   * the conversation belongs to the stage now, not the list.
   */
  async openRoomTab(id) {
    this._ensureRoomTabsState();
    if (typeof id !== 'string' || !id) return;
    if (!this.roomTabs.has(id)) this.roomTabs.set(id, { id, name: id.slice(0, 8) });
    if (!this.roomTabOrder.includes(id)) this.roomTabOrder.push(id);

    if (this.activeRoomId && this.activeRoomId !== id) this._stashActiveRoomDraft();
    // A grid (or split) is a different stage; pick the room over it, as a
    // session tab does, without forgetting the grid for Tiles.
    if (this._tileGrid?.open) this.closeTileGrid?.({ keepStored: true, reselect: false });
    this.closeTasks?.();
    this._hideWebviewLayer?.();

    this.activeRoomId = id;
    document.querySelector('.main')?.classList.add('room-active');
    this.hideWelcome?.();
    this._roomTabStale.delete(id);
    this._renderActiveRoomTab({ loading: !this._roomTabLoaded.has(id) });
    this.renderSessionTabs?.();
    this._updateActiveRoomTab();
    this._startRoomPoll?.();
    this._scrollActiveTabIntoView?.(id);
    this._persistRoomTabs();

    const data = await this._fetchRoomTab(id);
    if (!data) {
      this._removeRoomTab(id);
      this.showToast?.('Room not found', 'warning');
      return;
    }
    if (this.activeRoomId !== id) return;
    this._renderActiveRoomTab();
    this.renderSessionTabs?.();
    this._updateActiveRoomTab();
    this._persistRoomTabs();
  },

  /** One panel only: the active room's detail, or a loading placeholder. */
  _renderActiveRoomTab({ loading = false } = {}) {
    const panel = document.getElementById('roomTabPanel');
    if (!panel) return;
    const id = this.activeRoomId;
    if (!id) {
      panel.innerHTML = '';
      return;
    }
    const room = this.roomTabs?.get?.(id);
    if (!room || (loading && !this._roomTabLoaded?.has(id))) {
      panel.innerHTML = '<div class="tasks-empty">Loading&hellip;</div>';
      return;
    }
    panel.innerHTML = this._roomDetailHtml(room, this.roomTabDrafts?.get?.(id) || null);
  },

  /** Keep the half-written composer when the next room takes the stage. */
  _stashActiveRoomDraft() {
    const id = this.activeRoomId;
    if (!id) return;
    this._ensureRoomTabsState();
    this.roomTabDrafts.set(id, this._readRoomDraft());
  },

  /**
   * Re-read the active room after SSE or the safety poll. Signature-gated (an
   * unchanged room must not repaint under a draft) and skipped while focus is
   * inside the panel, except for the action-triggered `force` refresh.
   */
  async _refreshActiveRoomTab({ force = false } = {}) {
    this._ensureRoomTabsState();
    const id = this.activeRoomId;
    if (!id) return;
    const panel = document.getElementById('roomTabPanel');
    const focusInside = !!(panel && typeof panel.contains === 'function' && panel.contains(document.activeElement));
    if (!force && focusInside) return;

    const previous = this.roomTabs.get(id);
    const previousSignature = previous ? this._roomUpdateSignature(previous) : null;
    const data = await this._fetchRoomTab(id);
    if (!data) {
      this._removeRoomTab(id);
      return;
    }
    if (this.activeRoomId !== id) return;
    this._persistRoomTabs();
    if (!force && previousSignature === this._roomUpdateSignature(data)) return;
    // Focus may have entered while the fetch was in flight.
    const stillFocused =
      !force && panel && typeof panel.contains === 'function' && panel.contains(document.activeElement);
    if (stillFocused) return;
    this._renderActiveRoomTab();
    this.renderSessionTabs?.();
    this._updateActiveRoomTab();
  },

  closeRoomTab(id) {
    this._removeRoomTab(id);
  },

  _removeRoomTab(id) {
    this._ensureRoomTabsState();
    const index = this.roomTabOrder.indexOf(id);
    const known = this.roomTabs.has(id);
    if (index < 0 && !known) return;
    if (index >= 0) this.roomTabOrder.splice(index, 1);
    this.roomTabs.delete(id);
    this.roomTabDrafts.delete(id);
    this._roomTabLoaded.delete(id);
    this._roomTabStale.delete(id);

    if (this.activeRoomId === id) this._closeActiveRoomTab(index);
    else this.renderSessionTabs?.();
    this._persistRoomTabs();
    this._syncRoomPoll?.();
  },

  /**
   * Closing the active room falls back to the next room tab, then the session
   * that was underneath, then the welcome screen.
   */
  _closeActiveRoomTab(index) {
    const next = this.roomTabOrder[index] ?? this.roomTabOrder[0] ?? null;
    this.activeRoomId = null;
    document.querySelector('.main')?.classList.remove('room-active');
    const panel = document.getElementById('roomTabPanel');
    if (panel) panel.innerHTML = '';
    this._updateActiveRoomTab();
    if (next) {
      void this.openRoomTab(next);
      return;
    }
    this.renderSessionTabs?.();
    if (this.activeSessionId && this.sessions?.has?.(this.activeSessionId)) {
      this._updateActiveTabImmediate?.(this.activeSessionId);
      this.hideWelcome?.();
      return;
    }
    this.showWelcome?.();
  },

  /** A session or web tab takes the stage: leave room mode without closing tabs. */
  _hideRoomLayer() {
    const main = document.querySelector('.main');
    if (!this.activeRoomId && !main?.classList.contains?.('room-active')) return;
    const previousSession = this.activeSessionId;
    this._stashActiveRoomDraft();
    this.activeRoomId = null;
    main?.classList.remove('room-active');
    const panel = document.getElementById('roomTabPanel');
    if (panel) panel.innerHTML = '';
    this._updateActiveRoomTab();
    // Leaving the room shows the stage that was underneath it. Light that
    // session's tab again; the room's render had unlit it, and a same-tab
    // selectSession() returns early before its usual highlight pass.
    if (previousSession && !this.activeWebviewId && this.sessions?.has?.(previousSession)) {
      this._updateActiveTabImmediate?.(previousSession);
    }
    this._syncRoomPoll?.();
  },
});
