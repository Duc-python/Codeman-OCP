/**
 * @fileoverview Control Room UI: the Rooms tab of the Workspace modal.
 *
 * A room is a durable, typed log shared by a fixed roster of sessions (see
 * `src/rooms.ts` and `docs/agent-workspace-plan.md`). This panel is the human
 * moderator: read the log, post a note/request/decision, hand one brief to a
 * member or to all of them, and export Markdown. It is deliberately not a chat
 * app: messages are data, and `Assign` is the only action that types a prompt.
 *
 * The backend broadcasts a minimal `room:changed` event (never message text);
 * the panel refreshes the open room and the list from it. A 30 s safety poll
 * remains for a dropped SSE stream. Closing the Workspace modal stops the timer.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (CodemanApp class, this.sessions, SSE listener table)
 * @dependency constants.js (escapeHtml, SSE_EVENTS)
 * @dependency tasks-ui.js (openTasks/closeTasks own the modal shell)
 * @dependency api-client.js at runtime (this._apiJson)
 * @loadorder 11.9 of 18, after tasks-ui.js
 */

const ROOM_KIND_LABELS = {
  status: 'Status',
  request: 'Request',
  result: 'Result',
  decision: 'Decision',
  note: 'Note',
};

/** Safety poll while the Rooms tab is open; `room:changed` is the normal path. */
const ROOM_POLL_MS = 30_000;

Object.assign(CodemanApp.prototype, {
  /** Switch the Workspace modal between the Tasks and Rooms panes. */
  async showWorkspaceTab(tab) {
    const rooms = tab === 'rooms';
    document.getElementById('workspaceTasksPane')?.toggleAttribute('hidden', rooms);
    document.getElementById('workspaceRoomsPane')?.toggleAttribute('hidden', !rooms);
    document.getElementById('workspaceTabTasks')?.classList.toggle('active', !rooms);
    document.getElementById('workspaceTabRooms')?.classList.toggle('active', rooms);
    document.getElementById('workspaceTabTasks')?.setAttribute('aria-selected', String(!rooms));
    document.getElementById('workspaceTabRooms')?.setAttribute('aria-selected', String(rooms));
    const newTask = document.getElementById('newTaskBtn');
    const newRoom = document.getElementById('newRoomBtn');
    if (newTask) newTask.hidden = rooms;
    if (newRoom) newRoom.hidden = !rooms;
    this.workspaceTab = rooms ? 'rooms' : 'tasks';
    if (rooms) {
      this._startRoomPoll();
      await this._loadRooms();
    } else {
      this._stopRoomPoll();
    }
  },

  async _loadRooms() {
    const data = await this._apiJson('/api/rooms');
    if (!data) {
      const list = document.getElementById('roomsList');
      if (list) list.innerHTML = '<div class="tasks-empty">Could not load rooms.</div>';
      return;
    }
    this.rooms = Array.isArray(data.rooms) ? data.rooms : [];
    if (this.workspaceRoom && !this.rooms.some((room) => room.id === this.workspaceRoom.id)) {
      this.workspaceRoom = null;
    }
    this.renderRooms();
  },

  renderRooms() {
    const list = document.getElementById('roomsList');
    if (!list) return;
    const rooms = Array.isArray(this.rooms) ? this.rooms : [];
    const search = (document.getElementById('roomsSearch')?.value || '').trim().toLowerCase();
    const visible = rooms.filter(
      (room) =>
        !search ||
        String(room.name || '')
          .toLowerCase()
          .includes(search)
    );
    if (!rooms.length) {
      list.innerHTML = '<div class="tasks-empty">No rooms yet. New Room gathers sessions around one goal.</div>';
      return;
    }
    if (!visible.length) {
      list.innerHTML = '<div class="tasks-empty">No room matches this filter.</div>';
      return;
    }
    const selectedId = this.workspaceRoom?.id;
    list.innerHTML = visible
      .map((room) => {
        const selected = room.id === selectedId ? ' selected' : '';
        const members = Array.isArray(room.memberSessionIds) ? room.memberSessionIds.length : 0;
        return (
          `<button type="button" class="room-row${selected}" data-room-id="${escapeHtml(room.id)}" onclick="app.selectRoom('${escapeHtml(room.id)}')">` +
          `<span class="room-row-title">${escapeHtml(room.name)}</span>` +
          `<span class="room-row-meta">${members} member${members === 1 ? '' : 's'}${
            room.messageCount ? ` · ${room.messageCount} message${room.messageCount === 1 ? '' : 's'}` : ''
          }</span>` +
          `</button>`
        );
      })
      .join('');
  },

  async selectRoom(id) {
    const data = await this._apiJson(`/api/rooms/${encodeURIComponent(id)}`);
    if (!data?.id) {
      this.showToast('Room not found', 'warning');
      return;
    }
    this.workspaceRoom = data;
    this._roomSignature = this._roomUpdateSignature(data);
    this.renderRooms();
    this.renderRoomDetail();
  },

  /** A cheap "did anything visible change" key: last message + roster states. */
  _roomUpdateSignature(room) {
    const messages = Array.isArray(room?.messages) ? room.messages : [];
    const members = Array.isArray(room?.members) ? room.members : [];
    return `${messages.length}:${messages[messages.length - 1]?.id || ''}:${members
      .map((member) => `${member.id}:${member.status || ''}:${member.alive ? 1 : 0}`)
      .join(',')}`;
  },

  /**
   * SSE `room:changed`: never carries text, only `{ roomId, messageId?, from?,
   * kind?, at? }`. Refresh the open room (signature-gated so an unchanged room
   * does not repaint under a draft) and the list. A closed panel does nothing.
   */
  _onRoomChanged(change) {
    if (!this._isTasksModalOpen() || this.workspaceTab !== 'rooms') return;
    const roomId = change && change.roomId ? String(change.roomId) : '';
    if (roomId && this.workspaceRoom?.id === roomId) this._refreshOpenRoom();
    Promise.resolve(this._loadRooms()).catch(() => undefined);
  },

  /** Re-read the open room and repaint only when its visible signature changed. */
  async _refreshOpenRoom() {
    const id = this.workspaceRoom?.id;
    if (!id) return;
    try {
      const data = await this._apiJson(`/api/rooms/${encodeURIComponent(id)}`);
      if (!data?.id || this.workspaceRoom?.id !== id) return;
      const signature = this._roomUpdateSignature(data);
      // No visible change: do not touch the DOM (a re-render would drop focus
      // from the composer mid-sentence).
      if (signature === this._roomSignature) return;
      // Someone is typing in this room: keep the draft and catch up after blur /
      // their next action instead of replacing the pane under them.
      const detail = document.getElementById('roomDetail');
      if (detail && detail.contains && detail.contains(document.activeElement)) return;
      this.workspaceRoom = data;
      this._roomSignature = signature;
      this.renderRoomDetail();
      this.renderRooms();
    } catch {
      // The slow poll (and the next event) retries.
    }
  },

  _startRoomPoll() {
    this._stopRoomPoll();
    // Safety net only: `room:changed` refreshes immediately. This catches a
    // dropped SSE stream (the app's watchdog reconnects, but a missed event is
    // cheap to repair).
    this._roomPollTimer = setInterval(() => {
      if (!this._isTasksModalOpen() || this.workspaceTab !== 'rooms') return;
      this._refreshOpenRoom();
    }, ROOM_POLL_MS);
  },

  _stopRoomPoll() {
    if (this._roomPollTimer) clearInterval(this._roomPollTimer);
    this._roomPollTimer = null;
  },

  /** Jump from a linked room to its workspace Task (the Tasks pane owns the detail). */
  async openRoomTask() {
    const taskId = this.workspaceRoom?.taskId;
    if (!taskId) return;
    await this.showWorkspaceTab('tasks');
    await this.selectTask?.(taskId);
  },

  renderRoomDetail() {
    const el = document.getElementById('roomDetail');
    if (!el) return;
    const room = this.workspaceRoom;
    if (!room) {
      el.innerHTML = '<div class="tasks-empty">Select a room, or create one with New Room.</div>';
      this._renderedRoomId = null;
      return;
    }
    // Keep an in-progress draft across poll-driven re-renders of the same room. A
    // new message can repaint the pane while the user is mid-sentence elsewhere on
    // the page; switching rooms deliberately starts clean.
    const sameRoom = this._renderedRoomId === room.id;
    const draft = sameRoom
      ? {
          message: document.getElementById('roomMessageText')?.value || '',
          kind: document.getElementById('roomMessageKind')?.value || 'note',
          target: document.getElementById('roomAssignTarget')?.value || '__all__',
          assign: document.getElementById('roomAssignText')?.value || '',
        }
      : null;
    this._renderedRoomId = room.id;
    const members = Array.isArray(room.members) ? room.members : [];
    const messages = Array.isArray(room.messages) ? room.messages : [];
    const roster = members
      .map(
        (member) =>
          `<span class="room-member${member.alive ? '' : ' offline'}" title="${escapeHtml(member.id)}">` +
          `<span class="room-member-dot${member.status === 'working' ? ' working' : member.status === 'waiting' ? ' waiting' : ''}"></span>` +
          `<span class="room-member-name" data-i18n-skip>${escapeHtml(member.name || member.id.slice(0, 8))}</span>` +
          `</span>`
      )
      .join('');
    const log = messages.length
      ? messages.map((message) => this._roomMessageHtml(message)).join('')
      : '<div class="tasks-empty">No messages yet.</div>';
    const taskLine = room.taskId
      ? `<div class="task-detail-sub">Task <code data-i18n-skip>${escapeHtml(room.taskId)}</code> ` +
        `<button class="btn-toolbar btn-sm" onclick="app.openRoomTask()">Open task</button></div>`
      : '';
    const options = [
      `<option value="__all__">All members</option>`,
      ...members.map(
        (member) =>
          `<option value="${escapeHtml(member.id)}"${member.alive ? '' : ' disabled'}>${escapeHtml(member.name || member.id.slice(0, 8))}${
            member.alive ? '' : ' (offline)'
          }</option>`
      ),
    ].join('');
    el.innerHTML = `
      <div class="room-detail-head">
        <div>
          <h4 class="task-detail-title">${escapeHtml(room.name)}</h4>
          <div class="task-detail-sub">${members.length} member${members.length === 1 ? '' : 's'}</div>
          ${taskLine}
        </div>
        <button class="btn-toolbar btn-sm" onclick="app.exportRoom()">Export Markdown</button>
      </div>
      <div class="room-roster">${roster || '<span class="task-muted">No members.</span>'}</div>
      <div class="room-log">${log}</div>
      <div class="room-assign">
        <div class="room-assign-label">Hand a brief to</div>
        <div class="room-assign-row">
          <select id="roomAssignTarget" class="tasks-status-filter" aria-label="Assignment target">${options}</select>
          <input type="text" id="roomAssignText" class="search-input" maxlength="2000" placeholder="One line of direction&hellip;" autocomplete="off">
          <button class="btn-toolbar btn-sm btn-primary" onclick="app.assignRoomBrief()">Assign</button>
        </div>
      </div>
      <div class="room-composer">
        <div class="room-composer-row">
          <select id="roomMessageKind" class="tasks-status-filter" aria-label="Message kind">
            <option value="note">Note</option>
            <option value="status">Status</option>
            <option value="request">Request</option>
            <option value="result">Result</option>
            <option value="decision">Decision</option>
          </select>
          <textarea id="roomMessageText" class="task-form-textarea" rows="2" maxlength="16384" placeholder="Post to the room&hellip;"></textarea>
        </div>
        <div class="room-composer-actions">
          <button class="btn-toolbar btn-sm btn-primary" onclick="app.postRoomMessage()">Post</button>
        </div>
      </div>
    `;
    if (!draft) return;
    const messageEl = document.getElementById('roomMessageText');
    if (messageEl && draft.message) messageEl.value = draft.message;
    const kindEl = document.getElementById('roomMessageKind');
    if (kindEl && ROOM_KIND_LABELS[draft.kind]) kindEl.value = draft.kind;
    const assignEl = document.getElementById('roomAssignText');
    if (assignEl && draft.assign) assignEl.value = draft.assign;
    const targetEl = document.getElementById('roomAssignTarget');
    if (targetEl) {
      const options = targetEl.options ? [...targetEl.options] : [];
      if (options.some((option) => option.value === draft.target && !option.disabled)) {
        targetEl.value = draft.target;
      }
    }
  },

  _roomMessageHtml(message) {
    const kind = String(message.kind || 'note');
    const from = String(message.from || '');
    const sender = from.startsWith('human:') ? from.slice(6) : this.sessions?.get?.(from)?.name || from.slice(0, 8);
    const time = new Date(Number(message.createdAt) || Date.now()).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    return (
      `<div class="room-message room-kind-${escapeHtml(kind)}">` +
      `<div class="room-message-head">` +
      `<span class="attention-kind-badge">${escapeHtml(ROOM_KIND_LABELS[kind] || kind)}</span>` +
      `<span class="room-message-from" data-i18n-skip>${escapeHtml(sender)}</span>` +
      `<span class="room-message-time" data-i18n-skip>${escapeHtml(time)}</span>` +
      `</div>` +
      `<div class="room-message-text" data-i18n-skip>${escapeHtml(message.text || '')}</div>` +
      `</div>`
    );
  },

  // ─── Create ─────────────────────────────────────────────────

  showRoomCreate() {
    const modal = document.getElementById('roomCreateModal');
    if (!modal) return;
    modal.classList.add('active');
    const name = document.getElementById('roomNameInput');
    if (name) {
      name.value = '';
      name.focus();
    }
    const members = document.getElementById('roomMemberList');
    if (members) {
      const sessions = [...(this.sessions?.values?.() || [])].filter((session) => session.status !== 'stopped');
      members.innerHTML = sessions.length
        ? sessions
            .map(
              (session) =>
                `<label class="room-member-option"><input type="checkbox" value="${escapeHtml(session.id)}">` +
                `<span class="room-member-name" data-i18n-skip>${escapeHtml(session.name || session.id.slice(0, 8))}</span>` +
                `<span class="task-muted" data-i18n-skip>${escapeHtml(session.mode || '')}</span></label>`
            )
            .join('')
        : '<div class="task-muted">No live sessions to add yet.</div>';
    }
    const error = document.getElementById('roomCreateError');
    if (error) {
      error.textContent = '';
      error.hidden = true;
    }
  },

  hideRoomCreate() {
    document.getElementById('roomCreateModal')?.classList.remove('active');
  },

  async createRoomFromForm() {
    const errorEl = document.getElementById('roomCreateError');
    const fail = (message) => {
      if (errorEl) {
        errorEl.textContent = message;
        errorEl.hidden = false;
      }
    };
    const name = document.getElementById('roomNameInput')?.value.trim() || '';
    if (!name) return fail('A room name is required.');
    const memberSessionIds = [...(document.querySelectorAll?.('#roomMemberList input:checked') || [])].map(
      (input) => input.value
    );
    const data = await this._apiJson('/api/rooms', {
      method: 'POST',
      body: { name, memberSessionIds },
    });
    if (!data?.id) return fail('The room could not be created.');
    this.hideRoomCreate();
    await this._loadRooms();
    await this.selectRoom(data.id);
    this.showToast('Room created', 'success');
  },

  // ─── Actions ────────────────────────────────────────────────

  async postRoomMessage() {
    const room = this.workspaceRoom;
    if (!room) return;
    const text = document.getElementById('roomMessageText')?.value.trim() || '';
    if (!text) return;
    const kind = document.getElementById('roomMessageKind')?.value || 'note';
    const data = await this._apiJson(`/api/rooms/${encodeURIComponent(room.id)}/messages`, {
      method: 'POST',
      body: { text, kind },
    });
    if (!data?.message) {
      this.showToast('The message could not be posted', 'error');
      return;
    }
    await this.selectRoom(room.id);
    const input = document.getElementById('roomMessageText');
    if (input) input.value = '';
  },

  async assignRoomBrief() {
    const room = this.workspaceRoom;
    if (!room) return;
    const text = document.getElementById('roomAssignText')?.value.trim() || '';
    if (!text) return;
    const target = document.getElementById('roomAssignTarget')?.value || '__all__';
    const body = target === '__all__' ? { text, all: true } : { text, sessionId: target };
    const data = await this._apiJson(`/api/rooms/${encodeURIComponent(room.id)}/assign`, {
      method: 'POST',
      body,
    });
    if (!data) {
      this.showToast('The assignment could not be delivered', 'error');
      return;
    }
    const results = Array.isArray(data.assigned) ? data.assigned : [];
    const delivered = results.filter((entry) => entry.posted).length;
    const failed = results.length - delivered;
    if (!delivered) {
      this.showToast(`No member could be assigned (${failed || 1} failed)`, 'warning');
    } else if (failed) {
      this.showToast(`Assigned to ${delivered} member${delivered === 1 ? '' : 's'}, ${failed} failed`, 'warning');
    } else {
      this.showToast(`Assigned to ${delivered} member${delivered === 1 ? '' : 's'}`, 'success');
    }
    await this.selectRoom(room.id);
    const input = document.getElementById('roomAssignText');
    if (input) input.value = '';
  },

  async exportRoom() {
    const room = this.workspaceRoom;
    if (!room) return;
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(room.id)}/export`, { method: 'POST' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const markdown = await res.text();
      const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `room-${room.name.replace(/[^a-z0-9_-]+/gi, '-').slice(0, 40) || room.id.slice(0, 8)}.md`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      console.error('Failed to export room:', err);
      this.showToast('The room could not be exported', 'error');
    }
  },
});
