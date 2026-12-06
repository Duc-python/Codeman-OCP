/**
 * @fileoverview Review editor inside the Git panel: a comment gutter on the diff, a review toolbar
 * (unresolved filter, send-to-agent, draft PR, checks) and the comment threads themselves.
 *
 * The W7 review backend is session-scoped and needs no new semantics here:
 *  - `GET/POST /api/sessions/:id/review-comments` list and create,
 *  - `PATCH/DELETE …/review-comments/:commentId` resolve/delete,
 *  - `POST …/review/send` posts the selected (or every unresolved) comment ids once,
 *  - `POST/GET …/pr` creates and reads the draft pull request,
 *  - `POST/GET …/checks` runs and reads project checks.
 * A missing `gh` answers 200 with `ok:false` and the exact command, which this panel offers to copy.
 *
 * Everything the server or a person wrote (comment bodies, authors, paths, check output, gh's own
 * words) is untrusted: it only reaches the DOM through `escapeHtml`, except the unified diff, which is
 * code and goes into a `data-i18n-skip` block escaped the same way. Nothing here uses `innerHTML`
 * with an unescaped value.
 *
 * The Git panel re-renders every 15 s (and after every status refresh). Comments and the open diff
 * live in `_review`, so a re-render repaints them; an unsent comment lives in `_reviewDraft`, so
 * typing is not lost when the poll replaces the diff, and focus is put back on the composer.
 * SSE `review:checkProgress` upserts a check batch by `runId` for the active session; the POST
 * response remains the fallback, and a missed event is repaired by the GET when the panel opens.
 *
 * @mixin Extends CodemanApp.prototype via Object.assign
 * @dependency app.js (activeSessionId, sessions, $, _api, _apiJson, _renderGitStatusPanel)
 * @dependency git-status-ui.js (_renderGitDiffView calls _reviewRenderDiffContent)
 * @dependency constants.js (escapeHtml)
 * @loadorder 12.575 of 16, after git-status-ui.js and before edit-history-ui.js
 */

/** The composer's input id; the draft is mirrored here so a re-render can restore the caret. */
const REVIEW_COMPOSER_ID = 'reviewComposerInput';

/** Toolbar elements and their disabled/busy rules depend on this one state object per session. */
function reviewEmptyState(sessionId) {
  return {
    sessionId,
    comments: [],
    knownIds: new Set(),
    loaded: false,
    loading: false,
    error: null,
    unresolvedOnly: false,
    selected: new Set(),
    sendBusy: false,
    status: '',
    statusKind: 'info',
    prView: null,
    prStored: null,
    prLoaded: false,
    prBusy: false,
    prReason: null,
    prCommand: null,
    prError: null,
    checks: [],
    checksLoaded: false,
    checksBusy: false,
    checksError: null,
  };
}

Object.assign(CodemanApp.prototype, {
  // ── Translation, state and small helpers ────────────────────────────────

  /** The panel's own copy goes through the real dictionary when it is loaded, English otherwise. */
  _reviewT(source, vars) {
    const translate = window.CodemanI18n?.t;
    if (typeof translate === 'function') {
      try {
        return translate(source, vars);
      } catch {
        /* fall through to the plain string */
      }
    }
    let out = source;
    for (const [key, value] of Object.entries(vars || {})) out = out.split(`{${key}}`).join(String(value));
    return out;
  },

  /** The review state for the session on screen, reset when the active session changed. */
  _reviewSessionState() {
    const sessionId = this.activeSessionId || null;
    if (!sessionId) {
      this._review = null;
      this._reviewDraft = null;
      return null;
    }
    if (!this._review || this._review.sessionId !== sessionId) {
      this._review = reviewEmptyState(sessionId);
      this._reviewDraft = null;
    }
    return this._review;
  },

  /** `workingDir`-relative path the comments route confines to; repos may sit below the folder. */
  _reviewFileKey(repoRoot, path) {
    const workingDir = (this.sessions?.get?.(this.activeSessionId)?.workingDir || '').replace(/\/+$/, '');
    const repo = (repoRoot || '').replace(/\/+$/, '');
    let file = String(path || '');
    if (workingDir && repo && repo !== workingDir && repo.startsWith(`${workingDir}/`)) {
      file = `${repo.slice(workingDir.length + 1)}/${file}`;
    }
    return file.replace(/\\/g, '/').replace(/^\/+/, '');
  },

  /** Remote, Docker and adopted sessions have no host-side repository for PRs or checks. */
  _reviewCanUseGit() {
    const session = this.sessions?.get?.(this.activeSessionId);
    return !!session && !session.remote && !session.docker && !session.isAdopted;
  },

  _reviewIsOpen() {
    return typeof this._isGitStatusPanelOpen === 'function' && this._isGitStatusPanelOpen();
  },

  _reviewRepaint() {
    this._renderReviewToolbar();
    if (this._reviewIsOpen()) this._renderGitStatusPanel();
  },

  _reviewSetStatus(text, kind = 'info') {
    const state = this._reviewSessionState();
    if (!state) return;
    state.status = text || '';
    state.statusKind = kind;
    this._renderReviewToolbar();
  },

  /** GET returning unwrapped data, or null. Kept in one place so the vm tests can stub `_apiJson`. */
  async _reviewGet(path) {
    if (typeof this._apiJson !== 'function') return null;
    try {
      return await this._apiJson(path);
    } catch {
      return null;
    }
  },

  /** One POST/PATCH/DELETE with the API envelope unwrapped and the server's message kept on failure. */
  async _reviewRequest(path, { method = 'POST', body } = {}) {
    if (typeof this._api !== 'function') {
      return { ok: false, status: 0, error: this._reviewT('Could not reach the server.') };
    }
    let res = null;
    try {
      res = await this._api(path, body === undefined ? { method } : { method, body });
    } catch {
      res = null;
    }
    if (!res) return { ok: false, status: 0, error: this._reviewT('Could not reach the server.') };
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    const failed = !res.ok || (payload && payload.success === false);
    if (failed) {
      return {
        ok: false,
        status: res.status || 0,
        error:
          (payload && typeof payload.error === 'string' && payload.error) ||
          this._reviewT('Request failed ({status})', { status: res.status || 0 }),
      };
    }
    return { ok: true, data: payload && payload.success === true && 'data' in payload ? payload.data : payload };
  },

  // ── Loading ─────────────────────────────────────────────────────────────

  /** Everything the toolbar shows, read once when the panel opens. */
  async loadReviewPanelState() {
    const state = this._reviewSessionState();
    if (!state) {
      this._renderReviewToolbar();
      return;
    }
    // Every open re-reads all three: a PR may have been merged and a check run may have finished
    // while the panel was closed, and the routes are cheap local reads.
    await Promise.all([this.loadReviewComments(), this.loadReviewPr(), this.loadReviewChecks()]);
  },

  async loadReviewComments() {
    const state = this._reviewSessionState();
    const sessionId = state?.sessionId;
    if (!state || !sessionId || state.loading) return;
    state.loading = true;
    const data = await this._reviewGet(`/api/sessions/${encodeURIComponent(sessionId)}/review-comments`);
    if (this.activeSessionId !== sessionId || this._review !== state) return;
    state.loading = false;
    if (data && Array.isArray(data.comments)) {
      state.comments = data.comments;
      state.loaded = true;
      state.error = null;
      this._reviewSyncSelection();
    } else {
      state.error = this._reviewT('Could not load review comments.');
    }
    this._renderReviewToolbar();
    if (this._reviewIsOpen()) this._renderGitStatusPanel();
  },

  async loadReviewPr() {
    const state = this._reviewSessionState();
    const sessionId = state?.sessionId;
    if (!state || !sessionId) return;
    if (!this._reviewCanUseGit()) {
      state.prLoaded = true;
      state.prView = null;
      state.prError = this._reviewT('Not available for remote, Docker or adopted sessions');
      this._renderReviewToolbar();
      return;
    }
    const data = await this._reviewGet(`/api/sessions/${encodeURIComponent(sessionId)}/pr`);
    if (this.activeSessionId !== sessionId || this._review !== state) return;
    state.prLoaded = true;
    if (data && typeof data === 'object') {
      const { stored, ...view } = data;
      state.prView = view;
      state.prStored = stored || null;
      state.prError = null;
    } else {
      state.prView = null;
      state.prError = this._reviewT('Could not load the pull request.');
    }
    this._renderReviewToolbar();
  },

  async loadReviewChecks() {
    const state = this._reviewSessionState();
    const sessionId = state?.sessionId;
    if (!state || !sessionId) return;
    if (!this._reviewCanUseGit()) {
      state.checksLoaded = true;
      state.checks = [];
      state.checksBusy = false;
      state.checksError = this._reviewT('Not available for remote, Docker or adopted sessions');
      this._renderReviewToolbar();
      return;
    }
    const data = await this._reviewGet(`/api/sessions/${encodeURIComponent(sessionId)}/checks`);
    if (this.activeSessionId !== sessionId || this._review !== state) return;
    state.checksLoaded = true;
    if (data && Array.isArray(data.runs)) {
      state.checks = data.runs;
      state.checksError = null;
      // The GET is the repair path for a missed SSE event and a dropped POST response: if no
      // batch is running, a stale busy flag must not keep the button disabled.
      if (!state.checks.some((run) => run.status === 'running')) state.checksBusy = false;
    } else {
      state.checksError = this._reviewT('Could not load checks.');
    }
    this._renderReviewToolbar();
  },

  /**
   * SSE `review:checkProgress`: upsert one batch by runId for the active session. The event carries
   * the same fields as GET /checks (never a working directory), and the POST response stays the
   * authority for callers that wait. A final event also clears the POST's busy flag, so a dropped
   * response still leaves the button usable; a missed event is repaired by the GET on panel open.
   * Only the toolbar/results repaint: the open diff and an unsent composer are left alone.
   */
  _onReviewCheckProgress(event) {
    const sessionId = event && typeof event.sessionId === 'string' ? event.sessionId : '';
    const run = event?.run;
    if (!sessionId || sessionId !== this.activeSessionId || !run || typeof run.runId !== 'string') return;
    if (typeof run.sessionId === 'string' && run.sessionId !== sessionId) return;
    const state = this._reviewSessionState();
    if (!state) return;
    const snapshot = { ...run, checks: Array.isArray(run.checks) ? run.checks : [] };
    const index = state.checks.findIndex((entry) => entry.runId === snapshot.runId);
    if (index === -1) state.checks.unshift(snapshot);
    else state.checks[index] = snapshot;
    state.checks.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    state.checksLoaded = true;
    state.checksError = null;
    // A stale run's final event must not re-enable the button while a newer batch is still going.
    if (snapshot.status !== 'running' && !state.checks.some((entry) => entry.status === 'running')) {
      state.checksBusy = false;
    }
    this._renderReviewToolbar();
  },

  /**
   * Keep the send selection across a repaint: a comment that just appeared is selected when it is
   * unresolved, a checkbox the user cleared stays cleared, and ids that are gone are dropped.
   */
  _reviewSyncSelection() {
    const state = this._review;
    if (!state) return;
    const present = new Set(state.comments.map((comment) => comment.id));
    for (const id of [...state.selected]) {
      const comment = state.comments.find((c) => c.id === id);
      if (!present.has(id) || !comment || comment.resolved) state.selected.delete(id);
    }
    for (const comment of state.comments) {
      if (comment.resolved || state.knownIds.has(comment.id)) continue;
      state.selected.add(comment.id);
    }
    state.knownIds = present;
  },

  // ── Toolbar ─────────────────────────────────────────────────────────────

  _renderReviewToolbar() {
    const bar = this.$('reviewToolbar');
    if (!bar) return;
    const state = this._reviewSessionState();
    bar.hidden = !state;
    if (!state) {
      const pr = this.$('reviewPrResult');
      const checks = this.$('reviewChecksResult');
      if (pr) {
        pr.hidden = true;
        pr.innerHTML = '';
      }
      if (checks) {
        checks.hidden = true;
        checks.innerHTML = '';
      }
      return;
    }
    const unresolved = state.comments.filter((comment) => !comment.resolved).length;
    const count = this.$('reviewCount');
    if (count)
      count.textContent = this._reviewT('{unresolved} unresolved of {total}', {
        unresolved,
        total: state.comments.length,
      });
    const filter = this.$('reviewUnresolvedOnly');
    if (filter) filter.checked = state.unresolvedOnly;

    const canUseGit = this._reviewCanUseGit();
    const send = this.$('reviewSendBtn');
    if (send) {
      send.disabled = state.sendBusy || unresolved === 0;
      send.setAttribute('aria-busy', state.sendBusy ? 'true' : 'false');
    }
    const pr = this.$('reviewPrBtn');
    if (pr) {
      pr.disabled = state.prBusy || !canUseGit;
      pr.setAttribute('aria-busy', state.prBusy ? 'true' : 'false');
    }
    const checks = this.$('reviewChecksBtn');
    if (checks) {
      const running = state.checksBusy || state.checks.some((run) => run.status === 'running');
      checks.disabled = running || !canUseGit;
      checks.setAttribute('aria-busy', running ? 'true' : 'false');
    }

    const status = this.$('reviewToolbarStatus');
    if (status) {
      status.textContent = state.status || '';
      if (state.statusKind && state.statusKind !== 'info') status.dataset.kind = state.statusKind;
      else delete status.dataset.kind;
    }
    this._renderReviewPrResult();
    this._renderReviewChecksResult();
  },

  _renderReviewPrResult() {
    const el = this.$('reviewPrResult');
    if (!el) return;
    const state = this._review;
    if (!state) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    const parts = [];
    const view = state.prView;
    if (state.prError) {
      parts.push(`<div class="review-error" role="alert">${escapeHtml(state.prError)}</div>`);
      if (state.prReason === 'gh-missing') {
        parts.push(
          `<div class="review-hint">${escapeHtml(
            this._reviewT('The GitHub CLI (gh) is not installed. Copy this command and run it where the repository is.')
          )}</div>`
        );
      } else if (state.prReason === 'gh-not-authenticated') {
        parts.push(
          `<div class="review-hint">${escapeHtml(
            this._reviewT('gh is not signed in. Copy this command and run it after gh auth login.')
          )}</div>`
        );
      }
      if (state.prCommand) parts.push(this._reviewCommandHtml(state.prCommand));
    } else if (view && view.ok && view.pr) {
      const pr = view.pr;
      const label = pr.number ? `PR #${escapeHtml(String(pr.number))}` : this._reviewT('Pull request');
      const href = this._reviewSafeUrl(pr.url);
      const link = href
        ? `<a class="review-pr-link" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
        : `<span class="review-pr-link">${label}</span>`;
      const bits = [link];
      if (pr.state) bits.push(`<span class="review-pr-state">${escapeHtml(String(pr.state))}</span>`);
      if (pr.title) bits.push(`<span class="review-pr-title" data-i18n-skip>${escapeHtml(String(pr.title))}</span>`);
      parts.push(`<div class="review-pr-line">${bits.join(' ')}</div>`);
    } else if (view && view.ok === false) {
      if (view.reason === 'no-pr') {
        parts.push(
          `<div class="review-empty">${escapeHtml(this._reviewT('No pull request yet for this branch.'))}</div>`
        );
      } else if (view.reason === 'gh-missing') {
        parts.push(
          `<div class="review-empty">${escapeHtml(this._reviewT('The GitHub CLI (gh) is not installed.'))}</div>`
        );
      } else {
        parts.push(
          `<div class="review-error">${escapeHtml(view.error || this._reviewT('Could not load the pull request.'))}</div>`
        );
      }
    }
    const stored = state.prStored;
    const storedHref = this._reviewSafeUrl(stored?.url);
    if (storedHref && !(view && view.ok && view.pr && view.pr.url === stored.url)) {
      parts.push(
        `<div class="review-pr-stored">${escapeHtml(this._reviewT('Last created PR'))}:
          <a class="review-pr-link" href="${escapeHtml(storedHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
            storedHref
          )}</a></div>`
      );
    }
    el.hidden = parts.length === 0;
    el.innerHTML = parts.join('');
  },

  /** Only http(s) URLs become links: escaping alone does not make a hostile scheme safe. */
  _reviewSafeUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : '';
  },

  _reviewCommandHtml(command) {
    return `<div class="review-command">
      <input class="review-command-input" type="text" readonly value="${escapeHtml(command)}" aria-label="${escapeHtml(
        this._reviewT('Copy command')
      )}">
      <button type="button" class="btn-toolbar btn-sm" data-review-action="copy-command" title="${escapeHtml(
        this._reviewT('Copy command')
      )}" aria-label="${escapeHtml(this._reviewT('Copy command'))}">${escapeHtml(this._reviewT('Copy command'))}</button>
    </div>`;
  },

  _renderReviewChecksResult() {
    const el = this.$('reviewChecksResult');
    if (!el) return;
    const state = this._review;
    if (!state) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    const parts = [];
    if (state.checksError) {
      parts.push(`<div class="review-error" role="alert">${escapeHtml(state.checksError)}</div>`);
    }
    const latest = state.checks[0];
    if (latest) {
      const summary =
        latest.status === 'passed'
          ? this._reviewT('Checks passed.')
          : latest.status === 'cancelled'
            ? this._reviewT('Checks cancelled.')
            : latest.status === 'running'
              ? this._reviewT('Running checks…')
              : this._reviewT('Checks failed.');
      parts.push(
        `<div class="review-checks-summary review-checks-summary--${escapeHtml(latest.status)}">${escapeHtml(summary)}</div>`
      );
      for (const check of latest.checks) {
        const status = this._reviewCheckStatusLabel(check.status);
        parts.push(`<div class="review-check review-check--${escapeHtml(check.status)}">
          <span class="review-check-name" data-i18n-skip>${escapeHtml(check.name)}</span>
          <span class="review-check-status">${escapeHtml(status)}</span>
          <span class="review-check-command" data-i18n-skip>${escapeHtml(check.command)}</span>
          ${
            check.outputTail
              ? `<details class="review-check-output"><summary>${escapeHtml(
                  this._reviewT('Output')
                )}</summary><pre data-i18n-skip>${escapeHtml(check.outputTail)}</pre></details>`
              : ''
          }
        </div>`);
      }
    } else if (!state.checksError) {
      parts.push(
        `<div class="review-empty">${escapeHtml(
          this._reviewT('No checks have run yet. Run checks to use the repository’s test/lint/build/typecheck scripts.')
        )}</div>`
      );
    }
    el.hidden = parts.length === 0;
    el.innerHTML = parts.join('');
  },

  _reviewCheckStatusLabel(status) {
    switch (status) {
      case 'passed':
        return this._reviewT('Check passed');
      case 'failed':
        return this._reviewT('Check failed');
      case 'timeout':
        return this._reviewT('Check timed out');
      case 'cancelled':
        return this._reviewT('Check cancelled');
      case 'error':
        return this._reviewT('Check error');
      default:
        return this._reviewT('Check running');
    }
  },

  setReviewUnresolvedOnly(checked) {
    const state = this._reviewSessionState();
    if (!state) return;
    state.unresolvedOnly = !!checked;
    this._reviewRepaint();
  },

  // ── Comments and the composer ───────────────────────────────────────────

  _reviewCommentCountsForFile(file) {
    const comments = this._review?.comments;
    return comments ? comments.filter((comment) => comment.file === file).length : 0;
  },

  /** Per-file badge in the Git list, keyed the same way as the composer. */
  _reviewFileCommentCount(file, repoData) {
    const state = this._review;
    if (!state || state.sessionId !== this.activeSessionId || !state.loaded) return 0;
    return this._reviewCommentCountsForFile(this._reviewFileKey(repoData?.repoRoot, file.path));
  },

  _reviewFileBadgeTitle(count) {
    return this._reviewT('{count} review comments on this file', { count });
  },

  /** A row's line numbers: old and new when the line is context, one side otherwise. */
  _reviewSidesForRow(row) {
    const sides = [];
    if (row.oldNo) sides.push(['old', row.oldNo]);
    if (row.newNo) sides.push(['new', row.newNo]);
    return sides;
  },

  _reviewCommentsAt(commentsByAnchor, side, line) {
    const state = this._review;
    const list = commentsByAnchor.get(`${side}:${line}`) || [];
    return state?.unresolvedOnly ? list.filter((comment) => !comment.resolved) : list;
  },

  _reviewCommentHtml(comment, { showFile = false } = {}) {
    const resolved = comment.resolved === true;
    const chips = [];
    if (resolved)
      chips.push(`<span class="review-chip review-chip--resolved">${escapeHtml(this._reviewT('Resolved'))}</span>`);
    if (comment.sentAt) chips.push(`<span class="review-chip">${escapeHtml(this._reviewT('Sent'))}</span>`);
    const select =
      resolved || !this._review
        ? ''
        : `<input type="checkbox" class="review-comment-select" data-review-select="${escapeHtml(
            comment.id
          )}" ${this._review.selected.has(comment.id) ? 'checked' : ''} aria-label="${escapeHtml(
            this._reviewT('Select review comment')
          )}">`;
    const author = comment.author
      ? `<span class="review-comment-author" data-i18n-skip>${escapeHtml(comment.author)}</span>`
      : '';
    const when = comment.createdAt
      ? `<span class="review-comment-time" data-i18n-skip>${escapeHtml(this._reviewWhen(comment.createdAt))}</span>`
      : '';
    const where = showFile
      ? `<span class="review-comment-file" data-i18n-skip>${escapeHtml(comment.file)}:${escapeHtml(
          String(comment.line)
        )} · ${escapeHtml(comment.side)}</span>`
      : '';
    return `<div class="review-comment${resolved ? ' review-comment--resolved' : ''}" data-comment-id="${escapeHtml(
      comment.id
    )}">
      <div class="review-comment-head">
        ${select}
        ${author}
        ${where}
        ${chips.join('')}
        ${when}
        <span class="review-comment-actions">
          <button type="button" class="review-link-btn" data-review-action="toggle-resolved" data-comment-id="${escapeHtml(
            comment.id
          )}">${escapeHtml(
            resolved ? this._reviewT('Unresolve review comment') : this._reviewT('Resolve review comment')
          )}</button>
          <button type="button" class="review-link-btn review-link-btn--danger" data-review-action="delete" data-comment-id="${escapeHtml(
            comment.id
          )}">${escapeHtml(this._reviewT('Delete review comment'))}</button>
        </span>
      </div>
      <div class="review-comment-body" data-i18n-skip>${escapeHtml(comment.body)}</div>
    </div>`;
  },

  _reviewWhen(ts) {
    const relative = this.formatRelativeTime?.(ts);
    if (relative) return relative;
    try {
      return new Date(ts).toLocaleString();
    } catch {
      return '';
    }
  },

  _reviewComposerHtml(draft) {
    return `<div class="review-composer" data-review-composer>
      <textarea id="${REVIEW_COMPOSER_ID}" class="review-composer-input" data-review-draft rows="2" placeholder="${escapeHtml(
        this._reviewT('Write a review comment…')
      )}" aria-label="${escapeHtml(this._reviewT('Review comment'))}">${escapeHtml(draft.body || '')}</textarea>
      <div class="review-composer-actions">
        <button type="button" class="btn-toolbar btn-sm" data-review-action="submit-comment">${escapeHtml(
          this._reviewT('Add review comment')
        )}</button>
        <button type="button" class="btn-toolbar btn-sm" data-review-action="cancel-comment">${escapeHtml(
          this._reviewT('Cancel review comment')
        )}</button>
      </div>
      <div class="review-composer-error" role="alert">${escapeHtml(draft.error || '')}</div>
    </div>`;
  },

  _reviewGutterHtml(side, line, file) {
    if (!line) return '<span class="git-diff-gutter git-diff-gutter--blank" aria-hidden="true"></span>';
    const label =
      side === 'old'
        ? this._reviewT('Comment on old line {line}', { line })
        : this._reviewT('Comment on new line {line}', { line });
    return `<button type="button" class="git-diff-gutter" data-review-action="compose" data-review-file="${escapeHtml(
      file
    )}" data-review-line="${escapeHtml(String(line))}" data-review-side="${escapeHtml(
      side
    )}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${escapeHtml(String(line))}</button>`;
  },

  /**
   * One unified-diff row. `@@` headers move the counters; `+`/`-` lines get one number, context
   * lines both, and the four diff header lines get none (they are not file content).
   */
  _reviewParseDiff(diff) {
    const rows = [];
    let oldNo = 0;
    let newNo = 0;
    let combined = false;
    const lines = String(diff || '').split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    for (const line of lines) {
      // A conflict's combined diff has two old ranges and two prefix columns; there is no single
      // old/new line number, so its body gets no gutter rather than a wrong one.
      if (line.startsWith('@@@ ')) {
        combined = true;
        oldNo = 0;
        newNo = 0;
        rows.push({ kind: 'hunk', text: line });
        continue;
      }
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        combined = false;
        oldNo = Number(hunk[1]);
        newNo = Number(hunk[2]);
        rows.push({ kind: 'hunk', text: line });
        continue;
      }
      if (
        /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode|Binary files)/.test(
          line
        )
      ) {
        rows.push({ kind: 'meta', text: line });
        continue;
      }
      if (combined) {
        rows.push({ kind: 'ctx', text: line });
        continue;
      }
      if (line.startsWith('+')) {
        rows.push({ kind: 'add', text: line, newNo });
        newNo += 1;
      } else if (line.startsWith('-')) {
        rows.push({ kind: 'del', text: line, oldNo });
        oldNo += 1;
      } else if (line.startsWith('\\')) {
        rows.push({ kind: 'meta', text: line });
      } else {
        rows.push({ kind: 'ctx', text: line, oldNo, newNo });
        oldNo += 1;
        newNo += 1;
      }
    }
    return rows;
  },

  _reviewDiffRowHtml(row, file, commentsByAnchor, draft, anchored) {
    const classes =
      row.kind === 'add'
        ? ' git-diff-line--add'
        : row.kind === 'del'
          ? ' git-diff-line--del'
          : row.kind === 'hunk'
            ? ' git-diff-line--hunk'
            : row.kind === 'meta'
              ? ' git-diff-line--meta'
              : '';
    const rowClass =
      row.kind === 'add'
        ? 'git-diff-row--add'
        : row.kind === 'del'
          ? 'git-diff-row--del'
          : row.kind === 'hunk'
            ? 'git-diff-row--hunk'
            : row.kind === 'meta'
              ? 'git-diff-row--meta'
              : 'git-diff-row--ctx';
    const threads = [];
    for (const [side, line] of this._reviewSidesForRow(row)) {
      for (const comment of this._reviewCommentsAt(commentsByAnchor, side, line)) {
        if (anchored.has(comment.id)) continue;
        anchored.add(comment.id);
        threads.push(this._reviewCommentHtml(comment));
      }
    }
    const composer =
      draft &&
      draft.file === file &&
      this._reviewSidesForRow(row).some(([side, line]) => draft.side === side && draft.line === line)
        ? this._reviewComposerHtml(draft)
        : '';
    return `<div class="git-diff-row ${rowClass}">
      ${this._reviewGutterHtml('old', row.oldNo, file)}${this._reviewGutterHtml('new', row.newNo, file)}
      <span class="git-diff-line${classes}">${escapeHtml(row.text)}\n</span>
    </div>${threads.length ? `<div class="review-thread">${threads.join('')}</div>` : ''}${composer}`;
  },

  /** The diff plus every comment thread the open file has, escaped, in one repaint. */
  _reviewRenderDiffContent(body, view) {
    if (!body) return;
    this._reviewEnsureDelegation(body);
    const state = this._reviewSessionState();
    const file = this._reviewFileKey(view.repoRoot, view.file.path);
    const fileComments = (state?.comments || []).filter((comment) => comment.file === file);
    const commentsByAnchor = new Map();
    for (const comment of fileComments) {
      const key = `${comment.side}:${comment.line}`;
      if (!commentsByAnchor.has(key)) commentsByAnchor.set(key, []);
      commentsByAnchor.get(key).push(comment);
    }
    const anchored = new Set();
    let html = '';
    const diff = view.result && typeof view.result.diff === 'string' ? view.result.diff : '';
    if (diff.trim()) {
      const rows = this._reviewParseDiff(diff);
      html += `<div class="git-diff" data-i18n-skip>${rows
        .map((row) => this._reviewDiffRowHtml(row, file, commentsByAnchor, this._reviewDraft, anchored))
        .join('')}</div>`;
    }
    const unanchored = fileComments.filter(
      (comment) => !anchored.has(comment.id) && (!state?.unresolvedOnly || !comment.resolved)
    );
    if (unanchored.length) {
      html += `<div class="review-reviewed-file" data-i18n-skip><div class="review-section-title">${escapeHtml(
        this._reviewT('Comments whose lines are not shown ({count})', { count: unanchored.length })
      )}</div>${unanchored.map((comment) => this._reviewCommentHtml(comment)).join('')}</div>`;
    }
    const elsewhere = (state?.comments || []).filter(
      (comment) => comment.file !== file && (!state?.unresolvedOnly || !comment.resolved)
    );
    if (elsewhere.length) {
      html += `<details class="review-other-files" data-i18n-skip><summary>${escapeHtml(
        this._reviewT('Comments on other files ({count})', { count: elsewhere.length })
      )}</summary>${elsewhere.map((comment) => this._reviewCommentHtml(comment, { showFile: true })).join('')}</details>`;
    }
    if (state && state.loaded && !state.comments.length) {
      html += `<div class="review-empty" data-i18n-skip>${escapeHtml(
        this._reviewT('No review comments yet. Click a line number in the diff to add one.')
      )}</div>`;
    } else if (
      state &&
      state.loaded &&
      fileComments.length &&
      state.unresolvedOnly &&
      !fileComments.some((comment) => !comment.resolved)
    ) {
      html += `<div class="review-empty">${escapeHtml(this._reviewT('No unresolved comments on this file.'))}</div>`;
    }
    if (html) body.insertAdjacentHTML('beforeend', html);
    this._reviewRestoreFocus(body);
  },

  /** Called by git-status-ui before it clears the diff: keep the composer's focus and caret. */
  _reviewPreserveFocus() {
    const draft = this._reviewDraft;
    if (!draft || typeof document === 'undefined') return;
    const active = document.activeElement;
    if (!active || active.id !== REVIEW_COMPOSER_ID) return;
    draft.focus = true;
    draft.caret = { start: active.selectionStart, end: active.selectionEnd };
  },

  _reviewRestoreFocus(body) {
    const draft = this._reviewDraft;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const wasComposer = active && active.id === REVIEW_COMPOSER_ID;
    if (!draft || (!draft.focus && !wasComposer)) return;
    draft.focus = false;
    const input = this.$?.(REVIEW_COMPOSER_ID);
    if (!input) return;
    try {
      input.focus();
      const end = input.value.length;
      const start = Number.isSafeInteger(draft.caret?.start) ? draft.caret.start : end;
      const stop = Number.isSafeInteger(draft.caret?.end) ? draft.caret.end : end;
      input.selectionStart = Math.min(start, end);
      input.selectionEnd = Math.min(stop, end);
    } catch {
      /* focus is a nicety; a fake DOM may not implement it */
    }
    draft.caret = undefined;
  },

  _reviewEnsureDelegation(body) {
    if (!body || body._reviewDelegated) return;
    if (typeof body.addEventListener !== 'function') return;
    body._reviewDelegated = true;
    body.addEventListener('click', (event) => this._reviewOnClick(event));
    body.addEventListener('input', (event) => this._reviewOnInput(event));
    body.addEventListener('change', (event) => this._reviewOnChange(event));
    body.addEventListener('keydown', (event) => this._reviewOnKeydown(event));
  },

  _reviewOnClick(event) {
    const target = event.target?.closest?.('[data-review-action]');
    if (!target) return;
    const action = target.dataset?.reviewAction;
    if (action === 'compose') {
      this._reviewOpenComposer(target.dataset.reviewFile, Number(target.dataset.reviewLine), target.dataset.reviewSide);
    } else if (action === 'submit-comment') {
      this._reviewSubmitComment();
    } else if (action === 'cancel-comment') {
      this._reviewCancelComposer();
    } else if (action === 'toggle-resolved') {
      this._reviewToggleResolved(target.dataset.commentId);
    } else if (action === 'delete') {
      this._reviewDeleteComment(target.dataset.commentId);
    } else if (action === 'copy-command') {
      this._reviewCopyCommand(target);
    }
  },

  _reviewOnInput(event) {
    const target = event.target;
    if (!target || target.dataset?.reviewDraft === undefined) return;
    if (this._reviewDraft) this._reviewDraft.body = target.value || '';
  },

  _reviewOnChange(event) {
    const target = event.target;
    const id = target?.dataset?.reviewSelect;
    if (!id || !this._review) return;
    if (target.checked) this._review.selected.add(id);
    else this._review.selected.delete(id);
  },

  _reviewOnKeydown(event) {
    const target = event.target;
    if (!target || target.dataset?.reviewDraft === undefined) return;
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      this._reviewCancelComposer();
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this._reviewSubmitComment();
    }
  },

  /** Open the composer on the clicked gutter, or close it when the same line is clicked again. */
  _reviewOpenComposer(file, line, side) {
    if (!file || !Number.isSafeInteger(line) || line <= 0 || (side !== 'old' && side !== 'new')) return;
    const draft = this._reviewDraft;
    if (draft && draft.file === file && draft.line === line && draft.side === side) {
      this._reviewCancelComposer();
      return;
    }
    this._reviewDraft = {
      sessionId: this.activeSessionId,
      file,
      line,
      side,
      body: draft && draft.file === file && draft.line === line && draft.side === side ? draft.body : '',
      error: '',
      focus: true,
    };
    this._reviewRepaint();
  },

  _reviewCancelComposer() {
    this._reviewDraft = null;
    this._reviewRepaint();
  },

  /** POST one comment. The body comes from the live textarea when there is one, else the draft. */
  async _reviewSubmitComment() {
    const draft = this._reviewDraft;
    const state = this._reviewSessionState();
    if (!draft || !state || draft.busy) return;
    const input = this.$?.(REVIEW_COMPOSER_ID);
    const body = String(input && typeof input.value === 'string' ? input.value : draft.body || '');
    if (!body.trim()) {
      draft.error = this._reviewT('Write a review comment first.');
      this._reviewRepaint();
      return;
    }
    draft.busy = true;
    const result = await this._reviewRequest(`/api/sessions/${encodeURIComponent(state.sessionId)}/review-comments`, {
      method: 'POST',
      body: { file: draft.file, line: draft.line, side: draft.side, body },
    });
    if (this._review !== state) return;
    draft.busy = false;
    if (!result.ok) {
      draft.error = result.error || this._reviewT('Could not add the review comment.');
      this._reviewRepaint();
      return;
    }
    if (result.data) state.comments.push(result.data);
    state.loaded = true;
    this._reviewSyncSelection();
    this._reviewDraft = null;
    this._reviewSetStatus(this._reviewT('Review comment added'), 'success');
    this._reviewRepaint();
  },

  async _reviewToggleResolved(commentId) {
    const state = this._reviewSessionState();
    const comment = state?.comments.find((c) => c.id === commentId);
    if (!state || !comment) return;
    const resolved = !comment.resolved;
    const result = await this._reviewRequest(
      `/api/sessions/${encodeURIComponent(state.sessionId)}/review-comments/${encodeURIComponent(commentId)}`,
      { method: 'PATCH', body: { resolved } }
    );
    if (this._review !== state) return;
    if (!result.ok) {
      this._reviewSetStatus(result.error || this._reviewT('Could not update the review comment.'), 'error');
      return;
    }
    const index = state.comments.findIndex((c) => c.id === commentId);
    if (index !== -1) state.comments[index] = result.data;
    if (resolved) state.selected.delete(commentId);
    this._reviewSetStatus(
      resolved ? this._reviewT('Review comment resolved') : this._reviewT('Review comment reopened'),
      'success'
    );
    this._reviewRepaint();
  },

  async _reviewDeleteComment(commentId) {
    const state = this._reviewSessionState();
    if (!state) return;
    const result = await this._reviewRequest(
      `/api/sessions/${encodeURIComponent(state.sessionId)}/review-comments/${encodeURIComponent(commentId)}`,
      { method: 'DELETE' }
    );
    if (this._review !== state) return;
    if (!result.ok) {
      this._reviewSetStatus(result.error || this._reviewT('Could not delete the review comment.'), 'error');
      return;
    }
    const index = state.comments.findIndex((c) => c.id === commentId);
    if (index !== -1) state.comments.splice(index, 1);
    state.selected.delete(commentId);
    this._reviewSetStatus(this._reviewT('Review comment deleted'), 'success');
    this._reviewRepaint();
  },

  async _reviewCopyCommand(button) {
    const command = this._review?.prCommand;
    if (!command) return;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied && typeof document !== 'undefined') {
      try {
        const input = document.createElement('textarea');
        input.value = command;
        document.body.appendChild(input);
        input.select();
        copied = document.execCommand?.('copy') === true;
        document.body.removeChild(input);
      } catch {
        copied = false;
      }
    }
    if (button && copied) {
      button.textContent = this._reviewT('Copied');
      button.setAttribute('aria-label', this._reviewT('Copied'));
    }
  },

  // ── Send review, draft PR and checks ────────────────────────────────────

  async sendReview() {
    const state = this._reviewSessionState();
    if (!state || state.sendBusy) return;
    const unresolved = state.comments.filter((comment) => !comment.resolved);
    if (!unresolved.length) {
      this._reviewSetStatus(this._reviewT('There are no unresolved review comments to send.'), 'warning');
      return;
    }
    const selected = unresolved.filter((comment) => state.selected.has(comment.id)).map((comment) => comment.id);
    state.sendBusy = true;
    state.status = this._reviewT('Sending review…');
    state.statusKind = 'info';
    this._renderReviewToolbar();
    const result = await this._reviewRequest(`/api/sessions/${encodeURIComponent(state.sessionId)}/review/send`, {
      method: 'POST',
      body: selected.length ? { commentIds: selected } : {},
    });
    if (this._review !== state) return;
    state.sendBusy = false;
    if (!result.ok) {
      this._reviewSetStatus(result.error || this._reviewT('Could not send the review.'), 'error');
      return;
    }
    const ids = Array.isArray(result.data?.commentIds) ? result.data.commentIds : [];
    const sentAt = typeof result.data?.sentAt === 'number' ? result.data.sentAt : Date.now();
    for (const comment of state.comments) {
      if (ids.includes(comment.id) && comment.sentAt === undefined) comment.sentAt = sentAt;
    }
    state.selected.clear();
    this._reviewSetStatus(this._reviewT('Sent {count} review comments', { count: ids.length }), 'success');
    this._reviewRepaint();
  },

  async createDraftPr() {
    const state = this._reviewSessionState();
    if (!state || state.prBusy || !this._reviewCanUseGit()) return;
    state.prBusy = true;
    state.prError = null;
    state.prReason = null;
    state.prCommand = null;
    state.status = this._reviewT('Creating draft PR…');
    state.statusKind = 'info';
    this._renderReviewToolbar();
    const result = await this._reviewRequest(`/api/sessions/${encodeURIComponent(state.sessionId)}/pr`, {
      method: 'POST',
      body: {},
    });
    if (this._review !== state) return;
    state.prBusy = false;
    const created = result.ok ? result.data : null;
    if (created && created.ok) {
      state.prView = { ok: true, pr: { url: created.url, number: created.number, state: 'OPEN' } };
      state.prStored = created.url
        ? { url: created.url, number: created.number, sessionId: state.sessionId }
        : state.prStored;
      this._reviewSetStatus(this._reviewT('Draft PR created.'), 'success');
    } else {
      const failure = created || {};
      state.prReason = failure.reason || null;
      state.prCommand = failure.command || null;
      state.prError = failure.error || (result.ok ? this._reviewT('Could not create the pull request.') : result.error);
      this._reviewSetStatus(state.prError, 'error');
    }
    this._reviewRepaint();
  },

  async runReviewChecks() {
    const state = this._reviewSessionState();
    if (!state || state.checksBusy || !this._reviewCanUseGit()) return;
    if (state.checks.some((run) => run.status === 'running')) return;
    const knownRunIds = new Set(state.checks.map((run) => run.runId));
    state.checksBusy = true;
    state.checksError = null;
    this._renderReviewToolbar();
    const result = await this._reviewRequest(`/api/sessions/${encodeURIComponent(state.sessionId)}/checks`, {
      method: 'POST',
      body: { confirm: true },
    });
    if (this._review !== state) return;
    state.checksBusy = false;
    if (!result.ok) {
      // The stream may already have delivered this batch (a dropped response is not a failed run).
      const streamed = state.checks.some((run) => !knownRunIds.has(run.runId));
      if (!streamed) state.checksError = result.error || this._reviewT('Could not run checks.');
    } else if (result.data && result.data.runId) {
      state.checks = [result.data, ...state.checks.filter((run) => run.runId !== result.data.runId)];
      state.checksLoaded = true;
    }
    this._reviewRepaint();
  },

  /** Called by git-status-ui.js when a file's diff opens: keep or drop the composer, load comments once. */
  _reviewPrepareDiff(view) {
    const state = this._reviewSessionState();
    if (!state || !view) return;
    const file = this._reviewFileKey(view.repoRoot, view.file?.path);
    if (this._reviewDraft && (this._reviewDraft.sessionId !== state.sessionId || this._reviewDraft.file !== file)) {
      this._reviewDraft = null;
    }
    this._renderReviewToolbar();
    if (!state.loaded && !state.loading) this.loadReviewComments().catch(() => {});
  },
});
