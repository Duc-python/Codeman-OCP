/**
 * @fileoverview Workspace Tasks UI: list grouped by status, task detail, creation
 * dialog, and the task's session/PR/archive actions.
 *
 * Backend: `src/tasks.ts` + `src/task-store.ts` + `src/web/routes/task-routes.ts`.
 * The list is the human half of the task model: the server drives `working →
 * review` from session events, but `done` is always a person's decision here.
 * Every action goes through the real route (start stops at one live writer per
 * worktree, archive refuses a dirty tree or a live session); this file never
 * duplicates those rules.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (CodemanApp class, this.sessions, this.cases, selectSession)
 * @dependency constants.js (escapeHtml)
 * @dependency api-client.js at runtime (this._apiJson)
 * @loadorder 11.8 of 18, after attention-ui.js, before reboot-restore-ui.js
 */

const TASK_STATUS_LABELS = {
  working: 'Working',
  blocked: 'Blocked',
  review: 'Ready to review',
  backlog: 'Backlog',
  done: 'Done',
  archived: 'Archived',
};

const TASK_STATUS_GROUPS = ['working', 'blocked', 'review', 'backlog', 'done', 'archived'];

Object.assign(CodemanApp.prototype, {
  /** Open the Tasks modal and load the list. */
  async openTasks() {
    const modal = document.getElementById('tasksModal');
    if (!modal) return;
    modal.classList.add('active');
    this._rememberOverlayFocus?.('_tasksPrevFocus');
    if (!this._tasksEscWired) {
      this._tasksEscWired = true;
      modal.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          this.closeTasks();
        }
      });
    }
    await this.showWorkspaceTab?.(this.workspaceTab === 'rooms' ? 'rooms' : 'tasks');
    await this._loadTasks();
    const focusId = this.workspaceTab === 'rooms' ? 'roomsSearch' : 'tasksSearch';
    document.getElementById(focusId)?.focus();
  },

  closeTasks() {
    const modal = document.getElementById('tasksModal');
    if (!modal?.classList?.contains('active')) return;
    modal.classList.remove('active');
    this._restoreOverlayFocus?.('_tasksPrevFocus', modal);
    this.hideTaskCreate();
    this._stopRoomPoll?.();
    this.hideRoomCreate?.();
  },

  async _loadTasks() {
    const data = await this._apiJson('/api/tasks');
    if (!data) {
      this._setTasksListMessage('Could not load tasks.');
      return;
    }
    this.workspaceTasks = Array.isArray(data.tasks) ? data.tasks : [];
    if (this.workspaceTaskDetail && !this.workspaceTasks.some((t) => t.id === this.workspaceTaskDetail.id)) {
      this.workspaceTaskDetail = null;
    }
    this.renderTasks();
    if (this.workspaceTaskDetail) this.renderTaskDetail();
  },

  /** SSE `workspaceTask:changed`: another device (or a session) moved a task. */
  _onWorkspaceTaskChanged(event) {
    if (!this._isTasksModalOpen()) return;
    const task = event?.task;
    if (task && Array.isArray(this.workspaceTasks)) {
      const index = this.workspaceTasks.findIndex((t) => t.id === task.id);
      if (index >= 0) this.workspaceTasks[index] = task;
      else this.workspaceTasks.unshift(task);
      this.renderTasks();
      if (this.workspaceTaskDetail?.id === task.id) {
        this.workspaceTaskDetail = task;
        this.renderTaskDetail();
      }
    }
    this._debouncedCall?.('tasksRefresh', () => this._loadTasks(), 300);
  },

  _isTasksModalOpen() {
    return !!document.getElementById('tasksModal')?.classList.contains('active');
  },

  _setTasksListMessage(message) {
    const list = document.getElementById('tasksList');
    if (list) list.innerHTML = `<div class="tasks-empty">${escapeHtml(message)}</div>`;
  },

  renderTasks() {
    const list = document.getElementById('tasksList');
    if (!list) return;
    const tasks = Array.isArray(this.workspaceTasks) ? this.workspaceTasks : [];
    const search = (document.getElementById('tasksSearch')?.value || '').trim().toLowerCase();
    const statusFilter = document.getElementById('tasksStatusFilter')?.value || '';
    const filtered = tasks.filter((task) => {
      if (statusFilter && task.status !== statusFilter) return false;
      if (!search) return true;
      return `${task.title}\n${task.goal}\n${task.caseName}\n${task.branch}`.toLowerCase().includes(search);
    });
    if (!tasks.length) {
      list.innerHTML =
        '<div class="tasks-empty">No tasks yet. New Task creates a worktree and starts an agent on a goal.</div>';
      return;
    }
    if (!filtered.length) {
      list.innerHTML = '<div class="tasks-empty">No task matches this filter.</div>';
      return;
    }
    const selectedId = this.workspaceTaskDetail?.id;
    let html = '';
    for (const status of TASK_STATUS_GROUPS) {
      const group = filtered.filter((task) => task.status === status);
      if (!group.length) continue;
      html += `<div class="tasks-group-label">${escapeHtml(TASK_STATUS_LABELS[status] || status)} <span>${group.length}</span></div>`;
      for (const task of group) {
        const selected = task.id === selectedId ? ' selected' : '';
        const live = this._taskLiveSession(task);
        const meta = [
          task.branch || 'no worktree yet',
          live ? `session ${live.name || live.id.slice(0, 8)}` : '',
          this._taskAge(task.updatedAt),
        ]
          .filter(Boolean)
          .join(' · ');
        html +=
          `<button type="button" class="task-row${selected}" data-task-id="${escapeHtml(task.id)}" onclick="app.selectTask('${escapeHtml(task.id)}')">` +
          `<span class="task-row-dot task-status-${escapeHtml(task.status)}" aria-hidden="true"></span>` +
          `<span class="task-row-body">` +
          `<span class="task-row-title">${escapeHtml(task.title)}</span>` +
          `<span class="task-row-meta" data-i18n-skip>${escapeHtml(meta)}</span>` +
          `</span>` +
          `</button>`;
      }
    }
    list.innerHTML = html;
  },

  async selectTask(id) {
    const data = await this._apiJson(`/api/tasks/${encodeURIComponent(id)}`);
    if (!data?.task) {
      this.showToast('Task not found', 'warning');
      return;
    }
    this.workspaceTaskDetail = data.task;
    this.workspaceTaskSessions = Array.isArray(data.sessions) ? data.sessions : [];
    this.renderTasks();
    this.renderTaskDetail();
    void this._loadTaskActivity(id);
  },

  /** The last few attention items for the selected task (Wave 8 task-level feed). */
  async _loadTaskActivity(taskId) {
    if (!taskId) return;
    this.workspaceTaskAttention = { taskId, items: [], loading: true };
    this.renderTaskActivity();
    const data = await this._apiJson(`/api/attention?taskId=${encodeURIComponent(taskId)}&limit=5&all=1`);
    if (this.workspaceTaskDetail?.id !== taskId) return;
    this.workspaceTaskAttention = {
      taskId,
      items: Array.isArray(data?.items) ? data.items : [],
      error: !data,
    };
    this.renderTaskActivity();
  },

  renderTaskActivity() {
    const el = document.getElementById('taskActivity');
    if (!el) return;
    const task = this.workspaceTaskDetail;
    if (!task) {
      el.innerHTML = '';
      return;
    }
    const state = this.workspaceTaskAttention;
    if (!state || state.taskId !== task.id || state.loading) {
      el.innerHTML = '<div class="task-muted">Loading activity&hellip;</div>';
      return;
    }
    if (state.error) {
      el.innerHTML = '<div class="task-muted">Could not load activity.</div>';
      return;
    }
    const items = Array.isArray(state.items) ? state.items : [];
    if (!items.length) {
      el.innerHTML = '<div class="task-muted">No activity yet.</div>';
      return;
    }
    el.innerHTML = items
      .map((item) => {
        const unread = !item.readAt;
        return (
          `<button type="button" class="task-activity-item${unread ? ' unread' : ''}" onclick="app.openTaskAttention('${escapeHtml(item.id)}')">` +
          `<span class="task-activity-dot${unread ? ' unread' : ''}" aria-hidden="true"></span>` +
          `<span class="task-activity-body">` +
          `<span class="task-activity-title">${escapeHtml(item.title || item.kind || 'Attention')}</span>` +
          (item.summary
            ? `<span class="task-activity-summary" data-i18n-skip>${escapeHtml(item.summary)}</span>`
            : '') +
          `</span>` +
          `<span class="task-activity-time" data-i18n-skip>${escapeHtml(this._taskAge(item.createdAt))}</span>` +
          `</button>`
        );
      })
      .join('');
  },

  /** Follow an activity row: mark it read and open its session when it is still live. */
  async openTaskAttention(id) {
    const item = (this.workspaceTaskAttention?.items || []).find((candidate) => candidate.id === id);
    if (!item) return;
    await this.markAttentionRead?.(id, true);
    item.readAt = Date.now();
    this.renderTaskActivity();
    if (item.sessionId && this.sessions?.has?.(item.sessionId)) {
      this.closeTasks();
      this.selectSession(item.sessionId);
    } else {
      this.showToast('That session is no longer available', 'warning');
    }
  },

  /** Called by the attention UI when a task-stamped item arrives or changes. */
  _onTaskAttentionEvent(item) {
    if (!this._isTasksModalOpen()) return;
    const taskId = this.workspaceTaskAttention?.taskId;
    if (taskId && item?.taskId === taskId) void this._loadTaskActivity(taskId);
  },

  renderTaskDetail() {
    const el = document.getElementById('taskDetail');
    if (!el) return;
    const task = this.workspaceTaskDetail;
    if (!task) {
      el.innerHTML = '<div class="tasks-empty">Select a task to see its goal, branch and sessions.</div>';
      return;
    }
    const sessions = Array.isArray(this.workspaceTaskSessions) ? this.workspaceTaskSessions : [];
    const tokens = this._taskTokenTotals(task);
    const live = this._taskLiveSession(task);
    const actions = [];
    if (sessions.length) {
      actions.push(
        `<button class="btn-toolbar btn-sm" onclick="app.openTaskSession('${escapeHtml(sessions[sessions.length - 1].id)}')">Open session</button>`
      );
    }
    if (!live && task.status !== 'done' && task.status !== 'archived') {
      actions.push(
        `<button class="btn-toolbar btn-sm btn-primary" onclick="app.startTask('${escapeHtml(task.id)}')">${task.sessionIds.length ? 'Start again' : 'Start'}</button>`
      );
    }
    if (live) {
      actions.push(`<button class="btn-toolbar btn-sm" onclick="app.stopTask('${escapeHtml(task.id)}')">Stop</button>`);
    }
    if (task.status === 'working' || task.status === 'blocked') {
      actions.push(
        `<button class="btn-toolbar btn-sm" onclick="app.patchTaskStatus('${escapeHtml(task.id)}','review')">Ready to review</button>`
      );
    }
    if (task.status === 'review') {
      actions.push(
        `<button class="btn-toolbar btn-sm" onclick="app.patchTaskStatus('${escapeHtml(task.id)}','done')">Mark done</button>`
      );
    }
    if (live && task.worktreePath) {
      actions.push(
        `<button class="btn-toolbar btn-sm" onclick="app.createTaskPr('${escapeHtml(task.id)}')">Draft PR</button>`
      );
    }
    if (task.status !== 'archived') {
      actions.push(
        `<button class="btn-toolbar btn-sm btn-danger" onclick="app.archiveTask('${escapeHtml(task.id)}')">Archive</button>`
      );
    }
    const prLine = task.prUrl
      ? `<a class="task-pr-link" href="${escapeHtml(task.prUrl)}" target="_blank" rel="noopener noreferrer">PR #${escapeHtml(String(task.prNumber || ''))}</a>`
      : task.prCommand
        ? `<div class="task-pr-command-label">Run this where the worktree is:</div><code class="task-pr-command" data-i18n-skip>${escapeHtml(task.prCommand)}</code>`
        : '';
    const sessionRows = sessions.length
      ? sessions
          .map(
            (session) =>
              `<button type="button" class="task-session-link" onclick="app.openTaskSession('${escapeHtml(session.id)}')">` +
              `<span class="task-session-name" data-i18n-skip>${escapeHtml(session.name || session.id.slice(0, 8))}</span>` +
              `<span class="task-session-meta" data-i18n-skip>${escapeHtml(session.mode || '')} · ${escapeHtml(session.status || '')}</span>` +
              `</button>`
          )
          .join('')
      : '<div class="task-field-value task-muted">No session started yet.</div>';
    el.innerHTML = `
      <div class="task-detail-head">
        <div>
          <h4 class="task-detail-title">${escapeHtml(task.title)}</h4>
          <div class="task-detail-sub" data-i18n-skip>${escapeHtml(task.caseName)}${task.branch ? ` · ${escapeHtml(task.branch)}` : ''}</div>
        </div>
        <span class="task-status-pill task-status-${escapeHtml(task.status)}">${escapeHtml(TASK_STATUS_LABELS[task.status] || task.status)}</span>
      </div>
      <div class="task-field">
        <div class="task-field-label">Goal</div>
        <div class="task-field-value task-goal" data-i18n-skip>${escapeHtml(task.goal)}</div>
      </div>
      ${
        task.definitionOfDone
          ? `<div class="task-field"><div class="task-field-label">Definition of done</div><div class="task-field-value" data-i18n-skip>${escapeHtml(task.definitionOfDone)}</div></div>`
          : ''
      }
      <div class="task-field">
        <div class="task-field-label">Worktree</div>
        <div class="task-field-value task-mono" data-i18n-skip>${escapeHtml(task.worktreePath || 'Not created yet')}</div>
      </div>
      <div class="task-field">
        <div class="task-field-label">Usage</div>
        <div class="task-field-value" data-i18n-skip>${escapeHtml(tokens)}</div>
      </div>
      <div class="task-field">
        <div class="task-field-label">Sessions</div>
        <div class="task-session-list">${sessionRows}</div>
      </div>
      <div class="task-field">
        <div class="task-field-label">Activity</div>
        <div id="taskActivity" class="task-activity"></div>
      </div>
      <div class="task-actions">${actions.join('')}</div>
      ${prLine ? `<div class="task-pr">${prLine}</div>` : ''}
    `;
    this.renderTaskActivity();
  },

  /** "12.3k tokens · $0.42" for every session the task ever ran. */
  _taskTokenTotals(task) {
    let input = 0;
    let output = 0;
    let cost = 0;
    for (const id of task.sessionIds || []) {
      const session = this.sessions?.get?.(id);
      if (!session) continue;
      input += Number(session.tokens?.input) || 0;
      output += Number(session.tokens?.output) || 0;
      cost += Number(session.totalCost) || 0;
    }
    if (input + output === 0) return 'No token data recorded yet.';
    const fmt = (n) => (typeof this.formatTokens === 'function' ? this.formatTokens(n) : String(n));
    return `${fmt(input)} in · ${fmt(output)} out${cost > 0 ? ` · $${cost.toFixed(2)}` : ''}`;
  },

  _taskLiveSession(task) {
    for (let i = (task.sessionIds || []).length - 1; i >= 0; i--) {
      const session = this.sessions?.get?.(task.sessionIds[i]);
      if (session && session.status !== 'stopped' && session.status !== 'error') return session;
    }
    return null;
  },

  _taskAge(updatedAt) {
    const s = Math.max(0, Math.floor((Date.now() - Number(updatedAt || 0)) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return `${Math.floor(s / 86400)}d`;
  },

  openTaskSession(sessionId) {
    if (typeof this.selectSession !== 'function') return;
    if (!this.sessions?.has?.(sessionId)) {
      this.showToast('That session is no longer available', 'warning');
      return;
    }
    this.closeTasks();
    this.selectSession(sessionId);
  },

  // ─── Creation ────────────────────────────────────────────────

  showTaskCreate() {
    const pane = document.getElementById('taskCreateModal');
    if (!pane) return;
    pane.classList.add('active');
    this._populateTaskCaseOptions();
    const title = document.getElementById('taskTitleInput');
    if (title) {
      title.value = '';
      title.focus();
    }
    for (const id of ['taskGoalInput', 'taskBaseBranchInput', 'taskDodInput']) {
      const field = document.getElementById(id);
      if (field) field.value = '';
    }
    const start = document.getElementById('taskStartImmediately');
    if (start) start.checked = true;
    const error = document.getElementById('taskCreateError');
    if (error) {
      error.textContent = '';
      error.hidden = true;
    }
  },

  hideTaskCreate() {
    document.getElementById('taskCreateModal')?.classList.remove('active');
  },

  _populateTaskCaseOptions() {
    const select = document.getElementById('taskCaseInput');
    if (!select) return;
    const cases = Array.isArray(this.cases) ? this.cases : [];
    const previous = select.value;
    select.innerHTML = cases
      .map((c) => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`)
      .join('');
    if (cases.some((c) => c.name === previous)) select.value = previous;
    else {
      const quickCase = document.getElementById('quickStartCase')?.value;
      if (quickCase && cases.some((c) => c.name === quickCase)) select.value = quickCase;
    }
  },

  async createTaskFromForm() {
    const errorEl = document.getElementById('taskCreateError');
    const fail = (message) => {
      if (errorEl) {
        errorEl.textContent = message;
        errorEl.hidden = false;
      }
    };
    const title = document.getElementById('taskTitleInput')?.value.trim() || '';
    const goal = document.getElementById('taskGoalInput')?.value.trim() || '';
    const caseName = document.getElementById('taskCaseInput')?.value || '';
    const baseBranch = document.getElementById('taskBaseBranchInput')?.value.trim() || undefined;
    const definitionOfDone = document.getElementById('taskDodInput')?.value.trim() || undefined;
    const start = document.getElementById('taskStartImmediately')?.checked === true;
    if (!title) return fail('A title is required.');
    if (!goal) return fail('A goal is required.');
    if (!caseName) return fail('Choose a case to hold the worktree.');

    const data = await this._apiJson('/api/tasks', {
      method: 'POST',
      body: { title, goal, caseName, baseBranch, definitionOfDone, start },
    });
    if (!data?.task) {
      return fail(
        'The task could not be created. The case must be a local repository (Docker/remote cases are refused).'
      );
    }
    this.hideTaskCreate();
    await this._loadTasks();
    await this.selectTask(data.task.id);
    if (data.sessionId) {
      this.showToast(start ? 'Task created; its session is starting' : 'Task created', 'success');
    }
  },

  // ─── Actions ─────────────────────────────────────────────────

  async startTask(id) {
    const data = await this._apiJson(`/api/tasks/${encodeURIComponent(id)}/start`, { method: 'POST', body: {} });
    if (!data?.task) {
      this.showToast('The task could not be started (another session may own its worktree)', 'error');
      return;
    }
    await this._loadTasks();
    await this.selectTask(id);
    this.showToast(data.attached ? 'Attached to the running session' : 'Task started', 'success');
  },

  async stopTask(id) {
    if (!confirm('Stop the task session? The worktree and its changes stay.')) return;
    const data = await this._apiJson(`/api/tasks/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} });
    if (!data?.task) {
      this.showToast('The task session could not be stopped', 'error');
      return;
    }
    await this._loadTasks();
    await this.selectTask(id);
    this.showToast('Task session stopped', 'success');
  },

  async patchTaskStatus(id, status) {
    const data = await this._apiJson(`/api/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: { status },
    });
    if (!data?.task) {
      this.showToast('That status change is not allowed from here', 'error');
      return;
    }
    await this._loadTasks();
    await this.selectTask(id);
  },

  async archiveTask(id) {
    if (!confirm('Archive this task? Its worktree is removed if it is clean and no session is running.')) return;
    const data = await this._apiJson(`/api/tasks/${encodeURIComponent(id)}/archive`, { method: 'POST', body: {} });
    if (!data?.task) {
      this.showToast('Archive refused: stop the session and commit or discard changes first', 'error');
      return;
    }
    await this._loadTasks();
    await this.selectTask(id);
    this.showToast('Task archived', 'success');
  },

  async createTaskPr(id) {
    const task = this.workspaceTaskDetail;
    if (!task || task.id !== id) return;
    const live = this._liveSessionForTask(task);
    if (!live) {
      this.showToast('Start the task session before creating a pull request', 'warning');
      return;
    }
    const data = await this._apiJson(`/api/sessions/${encodeURIComponent(live)}/pr`, {
      method: 'POST',
      body: { title: task.title, body: task.goal.slice(0, 20000), draft: true },
    });
    if (!data) {
      this.showToast('The pull request could not be created', 'error');
      return;
    }
    if (data.ok && data.url) {
      task.prUrl = data.url;
      task.prNumber = data.number;
      this.showToast(`Draft PR #${data.number || ''} created`, 'success');
    } else if (data.command) {
      this.showToast('gh is unavailable; the command is on the task card', 'warning');
      task.prCommand = data.command;
    } else {
      this.showToast(data.error || 'The pull request could not be created', 'error');
    }
    this.renderTaskDetail();
  },

  /** The newest live session id for the PR route, which is session-scoped. */
  _liveSessionForTask(task) {
    for (let i = (task.sessionIds || []).length - 1; i >= 0; i--) {
      const id = task.sessionIds[i];
      const session = this.sessions?.get?.(id);
      if (session && session.status !== 'stopped' && session.status !== 'error') return id;
    }
    return null;
  },
});
