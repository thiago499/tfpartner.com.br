(() => {
  'use strict';

  const API_BASE = 'https://app.tfpartner.com.br/api/nimbus';
  const LOGIN_BASE = 'https://app.tfpartner.com.br/login';
  const panel = document.getElementById('comments');
  if (!panel) return;

  const get = id => document.getElementById(id);
  const ui = {
    chapter: get('comments-chapter'),
    message: get('comments-message'),
    refresh: get('comments-refresh'),
    access: get('comments-access'),
    accessMessage: get('comments-access-message'),
    login: get('comments-login'),
    thread: get('comments-thread'),
    list: get('comments-list'),
    empty: get('comments-empty'),
    form: get('comment-form'),
    body: get('comment-body'),
    user: get('comments-user'),
    publish: get('comment-publish'),
    formMessage: get('comment-form-message')
  };

  const state = {
    auth: 'checking',
    user: null,
    chapterId: '',
    chapterTitle: '',
    comments: [],
    loadedChapter: '',
    checking: false,
    loading: false,
    mutation: null,
    sessionRequest: 0,
    feedRequest: 0
  };

  // Drafts never leave this tab until the user publishes or saves a comment.
  const drafts = new Map();
  const publicationRequests = new Map();
  const edits = new Map();
  const confirmations = new Map();
  const composerErrors = new Map();
  const itemErrors = new Map();
  let sessionController = null;
  let feedController = null;
  let composerContextKey = '';
  let refreshAfterMutation = false;
  let lastFocusRefresh = 0;

  const dates = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function userId(user = state.user) {
    return user ? String(user.id ?? '') : '';
  }

  function chapterKey(chapterId = state.chapterId, user = state.user) {
    return JSON.stringify([userId(user), String(chapterId)]);
  }

  function itemKey(chapter, id) {
    return JSON.stringify([chapter, String(id)]);
  }

  function validUser(user) {
    return Boolean(user && userId(user) && typeof user.email === 'string');
  }

  function updateLoginLink() {
    const url = new URL(LOGIN_BASE);
    url.searchParams.set('service', 'nimbus');
    url.searchParams.set('returnTo', location.href);
    ui.login.href = url.href;
  }

  function showMessage(message, tone = '') {
    ui.message.textContent = message;
    ui.message.hidden = !message;
    ui.message.className = 'comments-message' + (tone ? ' is-' + tone : '');
    ui.message.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  }

  function rememberDraft() {
    if (!composerContextKey) return;
    const key = composerContextKey;
    if (ui.body.value) drafts.set(key, ui.body.value);
    else drafts.delete(key);
    const publication = publicationRequests.get(key);
    if (publication && publication.body !== normalizePublicationBody(ui.body.value)) publicationRequests.delete(key);
  }

  function normalizePublicationBody(body) {
    return body.replace(/\r\n/g, '\n').trim();
  }

  function publicationRequestId(key, body) {
    body = normalizePublicationBody(body);
    const existing = publicationRequests.get(key);
    if (existing?.body === body) return existing.requestId;
    let requestId;
    if (typeof globalThis.crypto.randomUUID === 'function') {
      requestId = globalThis.crypto.randomUUID();
    } else {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6] & 0x0f) | 0x40;
      bytes[8] = (bytes[8] & 0x3f) | 0x80;
      const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
      requestId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
    }
    publicationRequests.set(key, { body, requestId });
    return requestId;
  }

  function emitCounts(counts, authenticated = true) {
    const safeCounts = Object.create(null);
    if (authenticated && counts && typeof counts === 'object') {
      for (const [id, count] of Object.entries(counts)) {
        if (Number.isSafeInteger(count) && count >= 0) safeCounts[id] = count;
      }
    }
    window.dispatchEvent(new CustomEvent('nimbus:comments-counts', {
      detail: { counts: authenticated ? safeCounts : null, authenticated }
    }));
  }

  function invalidateFeed() {
    state.feedRequest += 1;
    feedController?.abort();
    feedController = null;
    state.loading = false;
  }

  function syncControls() {
    const busy = Boolean(state.mutation);
    const busyHere = busy && state.mutation.chapterId === state.chapterId;
    const loaded = state.auth === 'authenticated' && state.loadedChapter === state.chapterId;
    panel.setAttribute('aria-busy', String(state.checking || state.loading || busyHere));
    ui.refresh.disabled = busy;
    ui.publish.disabled = busy || !loaded || !ui.body.value.trim();
    ui.publish.textContent = busyHere && state.mutation.method === 'POST'
      ? 'Publicando…'
      : 'Publicar comentário';
    ui.body.disabled = busyHere && state.mutation.method === 'POST';
    panel.querySelectorAll('[data-comment-control]').forEach(button => {
      const isSave = button.dataset.commentControl === 'save';
      const field = isSave ? button.closest('form')?.querySelector('textarea') : null;
      button.disabled = busy || (isSave && !field?.value.trim());
    });
    panel.querySelectorAll('.comment-edit-form textarea').forEach(field => {
      field.disabled = busyHere;
    });
  }

  function renderComposer() {
    const key = chapterKey();
    const value = drafts.get(key) || '';
    composerContextKey = key;
    if (ui.body.value !== value) ui.body.value = value;
    ui.user.textContent = state.user
      ? 'Comentando como ' + (state.user.name || state.user.email)
      : '';
    const error = composerErrors.get(key) || '';
    ui.formMessage.textContent = error;
    ui.formMessage.hidden = !error;
    syncControls();
  }

  function lockedAccess(status) {
    rememberDraft();
    invalidateFeed();
    state.auth = status === 403 ? 'forbidden' : 'unauthenticated';
    state.user = null;
    state.comments = [];
    state.loadedChapter = '';
    ui.list.replaceChildren();
    ui.thread.hidden = true;
    ui.body.value = '';
    composerContextKey = '';
    ui.access.hidden = false;
    ui.accessMessage.textContent = status === 403
      ? 'Este e-mail não tem acesso aos comentários deste player. Entre com um e-mail autorizado.'
      : 'Entre com seu e-mail autorizado para ver e publicar comentários.';
    ui.login.textContent = status === 403 ? 'Entrar com outro e-mail' : 'Entrar com meu e-mail';
    updateLoginLink();
    showMessage('');
    emitCounts(null, false);
    syncControls();
  }

  async function request(path, options = {}) {
    const headers = { Accept: 'application/json' };
    const init = {
      method: options.method || 'GET',
      credentials: 'include',
      cache: 'no-store',
      headers,
      signal: options.signal
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const response = await fetch(API_BASE + path, init);
    let data = null;
    try {
      data = await response.json();
    } catch (_) {
      // A redirect or an HTML error is not a successful API response.
    }
    if (!response.ok) {
      const error = new Error(
        typeof data?.error === 'string' ? data.error : 'Não foi possível concluir a solicitação.'
      );
      error.status = response.status;
      error.code = data?.code || '';
      throw error;
    }
    if (!data || typeof data !== 'object') {
      throw new Error('Não foi possível ler a resposta do serviço. Tente atualizar os comentários.');
    }
    return data;
  }

  function validateFeed(data, chapterId) {
    if (!validUser(data.user) || !Array.isArray(data.comments)
      || !data.counts || typeof data.counts !== 'object') {
      throw new Error('Não foi possível carregar os comentários. Tente novamente.');
    }
    for (const comment of data.comments) {
      if (!comment || comment.id === undefined
        || String(comment.chapterId) !== chapterId
        || typeof comment.body !== 'string'
        || (comment.canEdit === true && comment.version === undefined)) {
        throw new Error('Não foi possível carregar os comentários deste capítulo.');
      }
    }
    return data;
  }

  function formatDate(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? 'Data não informada' : dates.format(date);
  }

  function actionButton(text, onClick, focusKey, extraClass = '') {
    const button = element('button', 'comment-action' + (extraClass ? ' ' + extraClass : ''), text);
    button.type = 'button';
    button.dataset.commentControl = 'action';
    button.dataset.focusKey = focusKey;
    button.addEventListener('click', onClick);
    return button;
  }

  function captureFocus() {
    const active = document.activeElement;
    if (!active || !ui.list.contains(active) || !active.dataset.focusKey) return null;
    return {
      key: active.dataset.focusKey,
      start: typeof active.selectionStart === 'number' ? active.selectionStart : null,
      end: typeof active.selectionEnd === 'number' ? active.selectionEnd : null
    };
  }

  function restoreFocus(saved) {
    if (!saved) return;
    const field = [...ui.list.querySelectorAll('[data-focus-key]')]
      .find(node => node.dataset.focusKey === saved.key);
    if (!field || field.disabled) return;
    field.focus({ preventScroll: true });
    if (saved.start !== null && typeof field.setSelectionRange === 'function') {
      field.setSelectionRange(saved.start, saved.end);
    }
  }

  function focusEdit(id) {
    const field = [...ui.list.querySelectorAll('textarea')]
      .find(node => node.dataset.focusKey === 'edit:' + id);
    field?.focus({ preventScroll: true });
  }

  function renderComment(comment) {
    const key = chapterKey();
    const id = String(comment.id);
    const currentEdit = edits.get(key);
    const editing = comment.canEdit === true && currentEdit?.id === id;
    const confirmation = confirmations.get(key);
    const confirming = comment.canEdit === true && confirmation?.id === id;
    const item = element('article', 'comment-item');
    item.setAttribute('role', 'listitem');
    const top = element('div', 'comment-top');
    const meta = element('div', 'comment-meta');
    meta.append(element('span', 'comment-author', comment.author?.name || 'Integrante da equipe'));
    const stamp = element('time', 'comment-time', formatDate(comment.createdAt));
    const created = new Date(comment.createdAt);
    if (!Number.isNaN(created.getTime())) stamp.dateTime = created.toISOString();
    if (comment.updatedAt && comment.updatedAt !== comment.createdAt) {
      stamp.textContent += ' · editado';
      stamp.title = 'Editado em ' + formatDate(comment.updatedAt);
    }
    meta.append(stamp);
    top.append(meta);

    if (comment.canEdit === true && !editing && !confirming) {
      const actions = element('div', 'comment-actions');
      actions.append(
        actionButton('Editar', () => {
          if (state.mutation) return;
          edits.set(key, { id, body: comment.body, version: comment.version });
          confirmations.delete(key);
          itemErrors.delete(itemKey(key, id));
          renderThread();
          focusEdit(id);
        }, 'edit-button:' + id),
        actionButton('Excluir', () => {
          if (state.mutation) return;
          confirmations.set(key, { id, version: comment.version });
          itemErrors.delete(itemKey(key, id));
          renderThread();
          restoreFocus({ key: 'cancel-delete:' + id, start: null, end: null });
        }, 'delete-button:' + id, 'is-danger')
      );
      top.append(actions);
    }
    item.append(top);

    if (editing) {
      const form = element('form', 'comment-edit-form');
      const label = element('label', '', 'Editar comentário');
      const field = element('textarea');
      field.rows = 5;
      field.required = true;
      field.value = currentEdit.body;
      field.dataset.focusKey = 'edit:' + id;
      label.append(field);
      form.append(label);
      const actions = element('div', 'comment-edit-actions');
      const saving = state.mutation?.chapterId === state.chapterId
        && state.mutation.method === 'PATCH' && state.mutation.commentId === id;
      const save = element('button', 'primary comment-save', saving ? 'Salvando…' : 'Salvar');
      save.type = 'submit';
      save.dataset.commentControl = 'save';
      save.dataset.focusKey = 'save:' + id;
      actions.append(save, actionButton('Cancelar', () => {
        if (state.mutation) return;
        edits.delete(key);
        itemErrors.delete(itemKey(key, id));
        renderThread();
        restoreFocus({ key: 'edit-button:' + id, start: null, end: null });
      }, 'cancel-edit:' + id));
      form.append(actions);
      field.addEventListener('input', () => {
        currentEdit.body = field.value;
        edits.set(key, currentEdit);
        syncControls();
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        if (!field.value.trim()) return;
        runMutation('PATCH', {
          id: comment.id,
          chapterId: state.chapterId,
          body: field.value.trim(),
          version: currentEdit.version
        });
      });
      item.append(form);
    } else {
      item.append(element('p', 'comment-body', comment.body));
    }

    if (confirming) {
      const confirm = element('div', 'comment-delete-confirm');
      confirm.setAttribute('role', 'group');
      confirm.setAttribute('aria-label', 'Confirmar exclusão do comentário');
      confirm.append(element('p', '', 'Excluir este comentário?'));
      const actions = element('div', 'comment-delete-actions');
      const deleting = state.mutation?.chapterId === state.chapterId
        && state.mutation.method === 'DELETE' && state.mutation.commentId === id;
      const remove = element('button', 'comment-delete-submit', deleting ? 'Excluindo…' : 'Excluir');
      remove.type = 'button';
      remove.dataset.commentControl = 'action';
      remove.dataset.focusKey = 'confirm-delete:' + id;
      remove.addEventListener('click', () => runMutation('DELETE', {
        id: comment.id,
        chapterId: state.chapterId,
        version: confirmation.version
      }));
      actions.append(remove, actionButton('Cancelar', () => {
        if (state.mutation) return;
        confirmations.delete(key);
        itemErrors.delete(itemKey(key, id));
        renderThread();
        restoreFocus({ key: 'delete-button:' + id, start: null, end: null });
      }, 'cancel-delete:' + id));
      confirm.append(actions);
      item.append(confirm);
    }

    const error = itemErrors.get(itemKey(key, id));
    if (error) {
      const message = element('p', 'comment-error', error);
      message.setAttribute('role', 'alert');
      item.append(message);
    }
    return item;
  }

  function renderThread() {
    const visible = state.auth === 'authenticated'
      && state.loadedChapter === state.chapterId && Boolean(state.chapterId);
    ui.thread.hidden = !visible;
    if (!visible) {
      syncControls();
      return;
    }
    const focus = captureFocus();
    ui.access.hidden = true;
    const fragment = document.createDocumentFragment();
    state.comments.forEach(comment => fragment.append(renderComment(comment)));
    ui.list.replaceChildren(fragment);
    ui.empty.hidden = state.comments.length !== 0;
    renderComposer();
    restoreFocus(focus);
  }

  function acceptFeed(data, chapterId) {
    if (state.user && userId(state.user) !== userId(data.user)) {
      rememberDraft();
      composerContextKey = '';
      state.comments = [];
      state.loadedChapter = '';
      ui.list.replaceChildren();
      ui.thread.hidden = true;
      ui.body.value = '';
    }
    state.user = data.user;
    state.auth = 'authenticated';
    emitCounts(data.counts);
    if (chapterId !== state.chapterId) return;
    state.comments = data.comments;
    state.loadedChapter = chapterId;
    state.loading = false;
    const key = chapterKey();
    const edit = edits.get(key);
    if (edit && !data.comments.some(comment => String(comment.id) === edit.id && comment.canEdit === true)) {
      edits.delete(key);
    }
    renderThread();
  }

  async function loadFeed() {
    if (!state.user || state.auth !== 'authenticated' || !state.chapterId) return;
    const chapterId = state.chapterId;
    const requestId = ++state.feedRequest;
    feedController?.abort();
    feedController = new AbortController();
    state.loading = true;
    if (state.loadedChapter !== chapterId) {
      state.comments = [];
      ui.list.replaceChildren();
      ui.thread.hidden = true;
    }
    showMessage(state.loadedChapter === chapterId ? 'Atualizando comentários…' : 'Carregando comentários…');
    syncControls();
    try {
      const data = await request('/comments?chapter=' + encodeURIComponent(chapterId), {
        signal: feedController.signal
      });
      if (requestId !== state.feedRequest || chapterId !== state.chapterId
        || state.auth !== 'authenticated') return;
      validateFeed(data, chapterId);
      acceptFeed(data, chapterId);
      showMessage('');
    } catch (error) {
      if (error.name === 'AbortError' || requestId !== state.feedRequest) return;
      if (error.status === 401 || error.status === 403) lockedAccess(error.status);
      else showMessage(error.status ? error.message : 'Não foi possível carregar os comentários. Tente atualizar.', 'error');
    } finally {
      if (requestId === state.feedRequest) {
        state.loading = false;
        syncControls();
      }
    }
  }

  async function refreshSession() {
    if (state.mutation) {
      refreshAfterMutation = true;
      return;
    }
    const requestId = ++state.sessionRequest;
    sessionController?.abort();
    sessionController = new AbortController();
    invalidateFeed();
    state.checking = true;
    updateLoginLink();
    if (!state.user) {
      state.auth = 'checking';
      ui.access.hidden = true;
      ui.thread.hidden = true;
      showMessage('Verificando acesso…');
    }
    syncControls();
    try {
      const data = await request('/session', { signal: sessionController.signal });
      if (requestId !== state.sessionRequest) return;
      if (!validUser(data.user)) throw new Error('Não foi possível verificar seu acesso.');
      if (state.user && userId(state.user) !== userId(data.user)) {
        rememberDraft();
        state.comments = [];
        state.loadedChapter = '';
        ui.list.replaceChildren();
        emitCounts(null, false);
      }
      state.user = data.user;
      state.auth = 'authenticated';
      ui.access.hidden = true;
      if (state.chapterId) await loadFeed();
      else showMessage('Selecione um capítulo para ver os comentários.');
    } catch (error) {
      if (error.name === 'AbortError' || requestId !== state.sessionRequest) return;
      if (error.status === 401 || error.status === 403) lockedAccess(error.status);
      else {
        if (!state.user) state.auth = 'error';
        showMessage('Não foi possível verificar seu acesso. Clique em Atualizar para tentar novamente.', 'error');
      }
    } finally {
      if (requestId === state.sessionRequest) {
        state.checking = false;
        syncControls();
      }
    }
  }

  async function runMutation(method, payload, rawDraft = '') {
    if (!state.user || state.auth !== 'authenticated' || state.mutation) return;
    if (payload.chapterId !== state.chapterId) return;
    const originUser = state.user;
    const key = chapterKey(payload.chapterId, originUser);
    const commentId = payload.id === undefined ? '' : String(payload.id);
    const operation = { method, chapterId: payload.chapterId, commentId };
    let reloadAfterConflict = false;
    state.mutation = operation;
    invalidateFeed();
    composerErrors.delete(key);
    if (commentId) itemErrors.delete(itemKey(key, commentId));
    renderThread();
    showMessage(method === 'POST' ? 'Publicando comentário…'
      : method === 'PATCH' ? 'Salvando comentário…' : 'Excluindo comentário…');

    try {
      if (method === 'POST') {
        payload = { ...payload, requestId: publicationRequestId(key, payload.body) };
      }
      const data = await request('/comments', { method, body: payload });
      validateFeed(data, payload.chapterId);
      if (method === 'POST') {
        if ((drafts.get(key) || '') === rawDraft) drafts.delete(key);
        if (publicationRequests.get(key)?.requestId === payload.requestId) publicationRequests.delete(key);
      } else if (method === 'PATCH') {
        edits.delete(key);
      } else {
        confirmations.delete(key);
        if (edits.get(key)?.id === commentId) edits.delete(key);
      }
      invalidateFeed();
      state.mutation = null;
      if (state.auth === 'authenticated' && userId(state.user) === userId(originUser)) {
        acceptFeed(data, payload.chapterId);
        if (state.chapterId === payload.chapterId) {
          showMessage(method === 'POST' ? 'Comentário publicado.'
            : method === 'PATCH' ? 'Comentário atualizado.' : 'Comentário excluído.', 'success');
        } else {
          await loadFeed();
        }
      } else {
        refreshAfterMutation = true;
      }
    } catch (error) {
      if (error.status === 401) {
        lockedAccess(401);
      } else {
        let message = error.status ? error.message
          : 'Não foi possível confirmar a gravação. Atualize os comentários antes de tentar novamente; seu rascunho foi mantido.';
        if (error.status === 409 && method !== 'POST') {
          reloadAfterConflict = true;
          message = method === 'PATCH'
            ? 'Este comentário foi alterado em outro acesso. Seu rascunho foi mantido. Cancele a edição para carregar a versão atual.'
            : 'Este comentário foi alterado em outro acesso. Atualize a lista antes de excluí-lo.';
          if (method === 'DELETE') confirmations.delete(key);
        }
        if (method === 'POST') composerErrors.set(key, message);
        else itemErrors.set(itemKey(key, commentId), message);
        if (state.chapterId === payload.chapterId && userId(state.user) === userId(originUser)) {
          showMessage(message, 'error');
        }
        if (error.status === 403) refreshAfterMutation = true;
      }
    } finally {
      if (state.mutation === operation) state.mutation = null;
      renderThread();
      syncControls();
      if (refreshAfterMutation) {
        refreshAfterMutation = false;
        refreshSession();
      } else if (reloadAfterConflict && state.chapterId === payload.chapterId
        && userId(state.user) === userId(originUser)) {
        loadFeed();
      }
    }
  }

  function selectChapter(detail) {
    if (!detail || typeof detail.chapterId !== 'string' || !detail.chapterId) return;
    const sameChapter = state.chapterId === detail.chapterId;
    if (!sameChapter) {
      rememberDraft();
      invalidateFeed();
      state.chapterId = detail.chapterId;
      state.comments = [];
      state.loadedChapter = '';
      ui.list.replaceChildren();
      ui.thread.hidden = true;
      ui.body.value = '';
      composerContextKey = '';
    }
    state.chapterTitle = typeof detail.title === 'string' ? detail.title : detail.chapterId;
    ui.chapter.textContent = state.chapterTitle;
    ui.list.setAttribute('aria-label', 'Comentários de ' + state.chapterTitle);
    updateLoginLink();
    if (state.auth === 'authenticated') {
      if (!sameChapter || state.loadedChapter !== state.chapterId) loadFeed();
    } else if (state.auth === 'checking') {
      showMessage('Verificando acesso…');
    }
  }

  ui.body.addEventListener('input', () => {
    rememberDraft();
    composerErrors.delete(chapterKey());
    ui.formMessage.hidden = true;
    ui.formMessage.textContent = '';
    syncControls();
  });

  ui.form.addEventListener('submit', event => {
    event.preventDefault();
    if (!ui.body.value.trim() || !state.chapterId) return;
    const rawDraft = ui.body.value;
    rememberDraft();
    runMutation('POST', { chapterId: state.chapterId, body: rawDraft.trim() }, rawDraft);
  });

  ui.refresh.addEventListener('click', refreshSession);
  ui.login.addEventListener('click', updateLoginLink);
  window.addEventListener('nimbus:chapter-selected', event => selectChapter(event.detail));

  function refreshOnReturn() {
    if (document.visibilityState !== 'visible') return;
    const now = Date.now();
    if (now - lastFocusRefresh < 1500) return;
    lastFocusRefresh = now;
    refreshSession();
  }

  window.addEventListener('focus', refreshOnReturn);
  document.addEventListener('visibilitychange', refreshOnReturn);
  if (panel.dataset.chapterId) {
    selectChapter({ chapterId: panel.dataset.chapterId, title: panel.dataset.chapterTitle });
  }
  refreshSession();
})();
