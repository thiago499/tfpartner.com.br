(() => {
  'use strict';

  const API = 'https://app.tfpartner.com.br/api/nimbus';
  const panel = document.getElementById('chapter-admin');
  if (!panel) return;
  const get = id => document.getElementById(id);
  const ui = {
    chapter: get('admin-chapter'), reload: get('admin-reload'),
    message: get('admin-message'), form: get('admin-form'), fields: get('admin-fields'),
    status: get('admin-status'), review: get('admin-review'), reviewField: get('admin-review-field'),
    drive: get('admin-drive-url'), driveHelp: get('admin-drive-help'), newVideo: get('admin-new-video'),
    currentVideo: get('admin-current-video'), conflict: get('admin-conflict'),
    conflictText: get('admin-conflict-text'), useCurrent: get('admin-use-current'),
    draftState: get('admin-draft-state'), save: get('admin-save')
  };
  const statuses = new Set(['Disponível', 'Em produção', 'Em finalização', 'Aguardando vídeo', 'Aguardando materiais']);
  // Keep the persisted/API stage stable while displaying the new terminology.
  const statusLabel = status => status === 'Disponível' ? 'Finalizado' : status;
  const reviews = new Set(['', 'Aguardando ajustes', 'Aprovado', 'Não aprovado']);
  const state = {
    user: null, catalog: null, verified: false, loading: false, saving: null,
    chapterId: panel.dataset.chapterId || '', chapterTitle: panel.dataset.chapterTitle || '',
    request: 0, controller: null
  };
  const playback = new Map();
  const drafts = new Map();
  const attempts = new Map();
  const notices = new Map();
  let refreshQueued = false;
  let lastFocusCheck = 0;

  function key(chapterId = state.chapterId, user = state.user) {
    return JSON.stringify([String(user?.id ?? ''), chapterId]);
  }

  function entry(chapterId = state.chapterId) {
    return state.catalog?.esquetes.find(chapter => chapter.id === chapterId);
  }

  function message(text, tone = '') {
    ui.message.textContent = text;
    ui.message.className = 'admin-message' + (tone ? ' is-' + tone : '');
    ui.message.setAttribute('role', tone === 'error' ? 'alert' : 'status');
  }

  function driveLink(value) {
    const text = value.trim();
    if (!text) return { valid: true, id: '', empty: true };
    if (/^[\w-]{10,200}$/.test(text)) return { valid: true, id: text, empty: false };
    try {
      const url = new URL(text);
      if (url.protocol !== 'https:' || url.hostname !== 'drive.google.com' || url.port
        || url.username || url.password) return { valid: false, id: '', empty: false };
      const path = url.pathname.match(/^\/file\/d\/([\w-]{10,200})(?:\/(?:view|preview))?\/?$/);
      const queryIds = url.searchParams.getAll('id');
      const id = path?.[1] || (/^\/(?:open|uc)$/.test(url.pathname) && queryIds.length === 1 ? queryIds[0] : '');
      return { valid: Boolean(id && /^[\w-]{10,200}$/.test(id)), id: id || '', empty: false };
    } catch (_) {
      return { valid: false, id: '', empty: false };
    }
  }

  function draftFor(chapter = entry()) {
    if (!chapter || !state.user || !state.catalog) return null;
    const draftKey = key(chapter.id);
    if (!drafts.has(draftKey)) {
      drafts.set(draftKey, {
        status: chapter.status, review: chapter.statusSecundario || '', driveUrl: '',
        version: state.catalog.version, candidateId: '', dirty: false,
        conflict: false, needsReload: false, invalidLink: false
      });
    }
    return drafts.get(draftKey);
  }

  function values(draft, chapter) {
    const link = driveLink(draft.driveUrl);
    const official = playback.get(chapter.id);
    const newVideo = link.valid && !link.empty && link.id !== (chapter.driveId || '')
      && (!official?.managed || link.id === official.driveId);
    const status = newVideo ? 'Disponível' : draft.status;
    return { link, newVideo, status, review: status === 'Disponível' ? draft.review : '' };
  }

  function changed(draft, chapter) {
    const value = values(draft, chapter);
    return value.status !== chapter.status || value.review !== (chapter.statusSecundario || '')
      || (!value.link.empty && (!value.link.valid || value.link.id !== (chapter.driveId || '')));
  }

  function payloadFor(draft, chapter) {
    const value = values(draft, chapter);
    const official = playback.get(chapter.id);
    // Synchronize the administrative catalog only on an intentional Finalizado save.
    const officialDriveUrl = official?.managed && value.status === 'Disponível'
      && official.driveId && official.driveId !== chapter.driveId ? official.driveId : '';
    return {
      chapterId: chapter.id, status: value.status, statusSecundario: value.review,
      driveUrl: draft.driveUrl.trim() || officialDriveUrl, version: draft.version
    };
  }

  function render() {
    panel.hidden = state.user?.isAdmin !== true;
    if (panel.hidden) return;
    ui.chapter.textContent = state.chapterTitle || entry()?.titulo || 'Selecione um capítulo.';
    const chapter = entry();
    const draft = draftFor(chapter);
    ui.form.hidden = !chapter || !draft;
    ui.reload.disabled = Boolean(state.saving);
    panel.setAttribute('aria-busy', String(state.loading || Boolean(state.saving)));
    if (!chapter || !draft) {
      const notice = notices.get(key());
      message(state.loading ? 'Carregando status…' : notice?.text || 'Selecione um capítulo para atualizar o status.',
        state.loading ? '' : notice?.tone || '');
      return;
    }
    const value = values(draft, chapter);
    const busy = state.loading || Boolean(state.saving) || !state.verified;
    ui.status.value = value.status;
    ui.review.value = draft.review;
    if (ui.drive.value !== draft.driveUrl) ui.drive.value = draft.driveUrl;
    const hasReview = value.status === 'Disponível';
    ui.reviewField.hidden = !hasReview;
    ui.fields.dataset.review = String(hasReview);
    ui.status.disabled = busy || value.newVideo;
    ui.review.disabled = busy;
    ui.drive.disabled = busy;
    ui.newVideo.hidden = !value.newVideo;
    ui.drive.setAttribute('aria-invalid', String(draft.invalidLink));
    const official = playback.get(chapter.id);
    const currentDriveId = official?.managed ? official.driveId : chapter.driveId;
    ui.driveHelp.textContent = official?.managed
      ? 'O player é sincronizado com a pasta oficial. Use apenas o link da versão atual.'
      : 'Deixe vazio para manter o vídeo atual.';
    ui.currentVideo.hidden = !currentDriveId;
    if (currentDriveId) ui.currentVideo.href = 'https://drive.google.com/file/d/' + currentDriveId + '/view';
    else ui.currentVideo.removeAttribute('href');
    ui.conflict.hidden = !draft.conflict;
    ui.conflictText.textContent = 'Valores atuais: ' + statusLabel(chapter.status) + ' · '
      + (chapter.statusSecundario || 'Sem avaliação') + '. Seu rascunho foi mantido; confira antes de salvar.';
    ui.useCurrent.disabled = busy;
    ui.save.disabled = busy || draft.needsReload || !changed(draft, chapter);
    ui.save.textContent = state.saving?.chapterId === chapter.id ? 'Salvando…' : 'Salvar status';
    ui.draftState.textContent = changed(draft, chapter) ? 'Alterações não salvas' : '';
    const notice = notices.get(key());
    if (state.saving) message('Salvando status…');
    else if (state.loading) message('Carregando status…');
    else message(notice?.text || '', notice?.tone || '');
  }

  function hideAdmin() {
    state.user = null;
    state.catalog = null;
    state.verified = false;
    panel.hidden = true;
    ui.form.hidden = true;
    ui.drive.value = '';
  }

  async function request(path, options = {}) {
    const headers = { Accept: 'application/json' };
    const init = {
      method: options.method || 'GET', headers, credentials: 'include',
      cache: 'no-store', signal: options.signal
    };
    if (options.body) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const response = await fetch(API + path, init);
    let data = null;
    try { data = await response.json(); } catch (_) {}
    if (!response.ok) {
      const error = new Error(typeof data?.error === 'string' ? data.error : 'Não foi possível atualizar o status.');
      error.status = response.status;
      error.code = data?.code || '';
      throw error;
    }
    if (!data || typeof data !== 'object') throw new Error('Resposta inválida do serviço.');
    return data;
  }

  function validateEnvelope(data) {
    if (data.user?.isAdmin !== true || !data.user.id) {
      const error = new Error('Acesso administrativo não autorizado.');
      error.status = 403;
      throw error;
    }
    const catalog = data.catalog;
    if (!catalog || catalog.schemaVersion !== 1 || !Number.isSafeInteger(catalog.version)
      || catalog.version < 0 || !Array.isArray(catalog.esquetes) || catalog.esquetes.length !== 25
      || new Set(catalog.esquetes.map(chapter => chapter.id)).size !== 25) {
      throw new Error('Não foi possível ler o catálogo atualizado.');
    }
    for (const chapter of catalog.esquetes) {
      if (!chapter || typeof chapter.id !== 'string' || typeof chapter.titulo !== 'string'
        || !statuses.has(chapter.status) || !reviews.has(chapter.statusSecundario || '')) {
        throw new Error('Não foi possível ler os status do catálogo.');
      }
    }
    return catalog;
  }

  function acceptEnvelope(data) {
    const catalog = validateEnvelope(data);
    if (state.catalog && catalog.version < state.catalog.version) return;
    state.user = data.user;
    state.catalog = catalog;
    state.verified = true;
    for (const chapter of catalog.esquetes) {
      const draftKey = key(chapter.id);
      const draft = drafts.get(draftKey);
      if (!draft) continue;
      if (draft.needsReload) {
        draft.version = catalog.version;
        draft.needsReload = false;
        draft.conflict = true;
        attempts.delete(draftKey);
        notices.set(draftKey, { text: 'Catálogo recarregado. Confira seu rascunho antes de salvar.', tone: 'error' });
      } else if (!draft.dirty || !changed(draft, chapter)) {
        if (draft.dirty && attempts.has(draftKey)) {
          notices.set(draftKey, { text: 'Os valores já estão publicados.', tone: 'success' });
        }
        drafts.delete(draftKey);
        attempts.delete(draftKey);
      }
    }
    render();
    window.dispatchEvent(new CustomEvent('nimbus:catalog-updated', { detail: { catalog } }));
  }

  async function refresh() {
    if (state.saving) { refreshQueued = true; return; }
    const requestId = ++state.request;
    state.controller?.abort();
    state.controller = new AbortController();
    state.loading = true;
    state.verified = false;
    render();
    try {
      const session = await request('/session', { signal: state.controller.signal });
      if (requestId !== state.request) return;
      if (session.user?.isAdmin !== true) { hideAdmin(); return; }
      state.user = session.user;
      render();
      const data = await request('/catalog', { signal: state.controller.signal });
      if (requestId !== state.request) return;
      acceptEnvelope(data);
    } catch (error) {
      if (error.name === 'AbortError' || requestId !== state.request) return;
      if (error.status === 401 || error.status === 403) hideAdmin();
      else {
        notices.set(key(), { text: 'Não foi possível carregar os status. Seu rascunho foi mantido; clique em Recarregar.', tone: 'error' });
      }
    } finally {
      if (requestId === state.request) { state.loading = false; render(); }
    }
  }

  function uuid() {
    if (typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const text = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
    return [text.slice(0, 8), text.slice(8, 12), text.slice(12, 16), text.slice(16, 20), text.slice(20)].join('-');
  }

  function readForm(event) {
    const chapter = entry();
    const draft = draftFor(chapter);
    if (!chapter || !draft || state.saving) return;
    draft.status = ui.status.value;
    draft.review = ui.review.value;
    draft.driveUrl = ui.drive.value;
    const link = driveLink(draft.driveUrl);
    if (event.target === ui.drive) {
      const official = playback.get(chapter.id);
      if (link.valid && !link.empty && link.id !== (chapter.driveId || '') && link.id !== draft.candidateId
        && (!official?.managed || link.id === official.driveId)) {
        draft.status = 'Disponível';
        draft.review = '';
      }
      draft.candidateId = link.valid ? link.id : '';
    }
    draft.invalidLink = false;
    draft.dirty = changed(draft, chapter);
    notices.delete(key());
    const signature = JSON.stringify(payloadFor(draft, chapter));
    if (attempts.get(key())?.signature !== signature) attempts.delete(key());
    render();
  }

  async function save(event) {
    event.preventDefault();
    const chapter = entry();
    const draft = draftFor(chapter);
    if (!chapter || !draft || !state.verified || state.user?.isAdmin !== true || state.saving || draft.needsReload) return;
    const draftKey = key();
    const value = values(draft, chapter);
    if (!value.link.valid) {
      draft.invalidLink = true;
      notices.set(draftKey, { text: 'Informe um link válido do Google Drive ou deixe o campo vazio para manter o vídeo atual.', tone: 'error' });
      render(); ui.drive.focus(); return;
    }
    const official = playback.get(chapter.id);
    if (official?.managed && !value.link.empty && value.link.id !== official.driveId) {
      draft.invalidLink = true;
      notices.set(draftKey, { text: 'Use somente o link da versão atual sincronizada pela pasta oficial.', tone: 'error' });
      render(); ui.drive.focus(); return;
    }
    if (value.status === 'Disponível' && (official?.managed ? !official.driveId : !chapter.driveId && !chapter.url && value.link.empty)) {
      notices.set(draftKey, { text: 'Vincule um vídeo do Google Drive para marcar o capítulo como Finalizado.', tone: 'error' });
      render(); ui.drive.focus(); return;
    }
    if (!changed(draft, chapter)) return;
    const payload = payloadFor(draft, chapter);
    const signature = JSON.stringify(payload);
    let attempt = attempts.get(draftKey);
    if (!attempt || attempt.signature !== signature) {
      attempt = { signature, requestId: uuid() };
      attempts.set(draftKey, attempt);
    }
    const operation = { chapterId: chapter.id, key: draftKey };
    state.request += 1;
    state.controller?.abort();
    state.loading = false;
    state.saving = operation;
    notices.delete(draftKey);
    render();
    let reloadConflict = false;
    try {
      const data = await request('/catalog', {
        method: 'PATCH', body: { ...payload, requestId: attempt.requestId }
      });
      validateEnvelope(data);
      drafts.delete(draftKey);
      attempts.delete(draftKey);
      notices.set(draftKey, { text: 'Status atualizado.', tone: 'success' });
      acceptEnvelope(data);
    } catch (error) {
      if (error.status === 401 || error.status === 403) hideAdmin();
      else if (error.status === 409) {
        draft.conflict = true;
        draft.needsReload = true;
        notices.set(draftKey, { text: 'O catálogo mudou. Vamos recarregar os valores atuais e manter seu rascunho para revisão.', tone: 'error' });
        reloadConflict = true;
      } else {
        notices.set(draftKey, {
          text: error.code === 'VIDEO_REQUIRED' ? 'Vincule um vídeo antes de marcar o capítulo como Finalizado.'
            : error.status ? error.message : 'Não foi possível confirmar a gravação. Seu rascunho foi mantido; tente salvar novamente.',
          tone: 'error'
        });
      }
    } finally {
      if (state.saving === operation) state.saving = null;
      render();
      if (reloadConflict || refreshQueued) { refreshQueued = false; refresh(); }
    }
  }

  ui.status.addEventListener('change', readForm);
  ui.review.addEventListener('change', readForm);
  ui.drive.addEventListener('input', readForm);
  ui.form.addEventListener('submit', save);
  ui.reload.addEventListener('click', refresh);
  ui.useCurrent.addEventListener('click', () => {
    if (state.saving) return;
    drafts.delete(key()); attempts.delete(key()); notices.delete(key()); render();
  });
  window.addEventListener('nimbus:chapter-selected', event => {
    if (!event.detail || typeof event.detail.chapterId !== 'string') return;
    state.chapterId = event.detail.chapterId;
    state.chapterTitle = event.detail.title || state.chapterId;
    playback.set(state.chapterId, { managed: event.detail.managed === true,
      driveId: /^[\w-]{10,200}$/.test(event.detail.playbackDriveId || '') ? event.detail.playbackDriveId : '' });
    render();
  });
  function onReturn() {
    if (document.visibilityState !== 'visible' || Date.now() - lastFocusCheck < 1500) return;
    lastFocusCheck = Date.now();
    refresh();
  }
  window.addEventListener('focus', onReturn);
  document.addEventListener('visibilitychange', onReturn);
  refresh();
})();
