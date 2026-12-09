'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const htmlCache = new Map();
  let state = { clients: [], session: null, capabilities: {} };
  let signedIn = false;
  let connected = false;
  let lastSuccess = 0;
  let viewerName = '';
  let authEpoch = 0;
  let authPending = false;
  let handoffPending = false;
  let pollTimer;
  let polling = false;
  let pollingEpoch = null;
  let mutationPending = false;
  let toastTimer;
  let clientsKey = '';
  let selectedClientId = '';
  let editorDirty = false;
  let endConfirmFor = null;
  let handoffOpenedFor = null;
  let lastPrimaryId = null;

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const readable = (value, fallback = 'Unknown') => typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;
  const label = (value) => readable(value, '').replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase());
  function millis(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
    const result = Date.parse(value);
    return Number.isFinite(result) ? result : null;
  }
  function time(value) {
    const stamp = millis(value);
    return stamp === null ? '—' : new Date(stamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function dateTime(value) {
    const stamp = millis(value);
    return stamp === null ? 'Time not available' : new Date(stamp).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function ago(value) {
    const stamp = millis(value);
    if (stamp === null) return '';
    const seconds = Math.max(0, Math.floor((Date.now() - stamp) / 1000));
    if (seconds < 5) return 'Just now';
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s ago`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m ago`;
  }
  function since(value) {
    const stamp = millis(value);
    if (stamp === null) return '';
    const seconds = Math.max(0, Math.floor((Date.now() - stamp) / 1000));
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
    return `${Math.floor(seconds / 3600)}h ${String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')}m`;
  }
  function countdown(seconds) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return hours ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
  }
  function safeUrl(value) {
    if (!value || typeof value !== 'string') return null;
    try {
      const url = new URL(value);
      return ['https:', 'http:', 'file:'].includes(url.protocol) ? url.href : null;
    } catch { return null; }
  }
  function link(value, text) {
    const url = safeUrl(value);
    return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>` : `<span>${esc(text)}</span>`;
  }
  function client() {
    return state.clients.find((item) => item.id === (isActive() ? state.session.clientId : selectedClientId)) || null;
  }
  function desktopMode() { return state.capabilities.reasoningMode === 'desktop-chat'; }
  function supportChat() { return state.capabilities.supportChats?.[client()?.id] || null; }
  function chatSupport() {
    if (!desktopMode()) return { active: true };
    const chat = supportChat();
    if (!chat) return { active: false, message: 'This client needs a dedicated Codex support chat.' };
    const title = readable(chat.title, 'the dedicated Codex chat');
    const start = `In ${title}, say “Start live support”. Arming the listener does not start an idle chat.`;
    if (!state.session || state.session.clientId !== client()?.id) return { active: false, message: start };
    const worker = state.session.worker;
    const heartbeat = Math.max(...[worker?.updatedAt, worker?.lastReviewAt, worker?.heartbeatAt].map(value => millis(value) || 0));
    const unavailable = ['offline', 'stopped', 'paused', 'error', 'blocked', 'unavailable', 'budget_reached'].includes(worker?.status);
    const active = !unavailable && heartbeat > 0 && Date.now() - heartbeat <= 45000 && (!worker?.threadId || worker.threadId === chat.threadId);
    if (active) return { active: true, message: `${title} is active. Talk to it directly to steer the session.` };
    return { active: false, message: `${worker?.status === 'paused' ? 'Codex support is paused.' : 'Codex support is not active.'} ${start}` };
  }
  function isActive() { return Boolean(state.session && state.session.phase !== 'ended'); }
  function setText(id, value) { const element = $(id); const text = String(value ?? ''); if (element.textContent !== text) element.textContent = text; }
  function setHTML(id, markup, follow = false) {
    if (htmlCache.get(id) === markup) return;
    const element = $(id);
    const scrollTop = element.scrollTop;
    const nearBottom = element.scrollHeight - element.clientHeight - scrollTop < 36;
    const focused = element.contains(document.activeElement) ? document.activeElement : null;
    const focusId = focused?.dataset?.suggestion;
    const focusAction = focused?.dataset?.status;
    element.innerHTML = markup;
    htmlCache.set(id, markup);
    if (follow && nearBottom) element.scrollTop = element.scrollHeight;
    else element.scrollTop = scrollTop;
    if (focusId && focusAction) {
      Array.from(element.querySelectorAll('[data-suggestion]')).find((item) => item.dataset.suggestion === focusId && item.dataset.status === focusAction)?.focus({ preventScroll: true });
    }
  }
  function toast(message, error = false) {
    clearTimeout(toastTimer);
    setText('toast', message);
    $('toast').classList.toggle('error', error);
    $('toast').hidden = false;
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, error ? 7000 : 3500);
  }
  function showLogin(message = '') {
    signedIn = false;
    connected = false;
    clearTimeout(pollTimer);
    $('boot-view').hidden = true;
    $('app-view').hidden = true;
    $('login-view').hidden = false;
    setText('login-error', message);
  }
  function endpoint(path) {
    const configured = document.querySelector('meta[name="whisperer-api-origin"]')?.content?.trim();
    let origin = location.origin;
    if (configured) {
      const url = new URL(configured);
      if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Whisperer has an invalid API address. Ask Ilya to check the panel setup.');
      origin = url.origin;
    }
    if (!/^\/api\/[a-z-]+$/.test(path)) throw new Error('Unknown panel endpoint.');
    return new URL(path, origin).href;
  }
  async function api(path, payload, download = false) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let response;
    try {
      response = await fetch(endpoint(path), {
        method: payload === undefined ? 'GET' : 'POST',
        credentials: 'include',
        redirect: 'error',
        headers: payload === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json', Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      });
      const data = !download || !response.ok ? await response.json().catch(() => ({})) : null;
      if (!response.ok) {
        const error = new Error(readable(data.error?.message || data.error || data.message, `Request failed (${response.status}).`));
        error.status = response.status;
        throw error;
      }
      if (download) {
        const filename = response.headers.get('Content-Disposition')?.match(/filename="([a-zA-Z0-9._-]+)"/)?.[1] || 'whisperer-handback.md';
        return { blob: await response.blob(), filename };
      }
      return data;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('The server took too long to respond. Its outcome may be unknown; check the session before retrying.');
      throw error;
    } finally { clearTimeout(timeout); }
  }
  async function mutate(path, payload, success) {
    if (mutationPending || authPending) return false;
    mutationPending = true;
    refreshControls();
    try {
      await api(path, payload);
      if (success) toast(success);
      await poll(false);
      return true;
    } catch (error) {
      if (error.status === 401) showLogin('Your session expired. Sign in again.');
      else toast(error.message || 'Unable to complete the request.', true);
      return false;
    } finally {
      mutationPending = false;
      refreshControls();
    }
  }
  async function control(type, extra = {}, success) {
    if (!state.session) return false;
    return mutate('/api/control', { sessionId: state.session.id, type, ...extra }, success);
  }
  function acceptState(result) {
    if (result.viewer) viewerName = result.viewer;
    state = { clients: Array.isArray(result.clients) ? result.clients : [], session: result.session || null, capabilities: result.capabilities || {} };
    signedIn = true;
    connected = true;
    lastSuccess = Date.now();
    $('boot-view').hidden = true;
    $('login-view').hidden = true;
    $('app-view').hidden = false;
    if (!viewerName && typeof result.viewer?.name === 'string') viewerName = result.viewer.name;
    if (viewerName) setText('viewer-name', viewerName);
    render();
  }
  async function signIn(path, payload) {
    if (authPending) return false;
    authPending = true;
    const epoch = ++authEpoch;
    clearTimeout(pollTimer);
    try {
      await api(path, payload);
      if (epoch !== authEpoch) return false;
      let result;
      try { result = await api('/api/state'); }
      catch (error) {
        if (error.status === 401) throw new Error('Sign-in was accepted, but this browser did not retain the private session. Use an updated browser with cookies enabled, or open the direct pilot link.');
        throw error;
      }
      if (epoch !== authEpoch) return false;
      if (!['Ilya', 'Alex'].includes(result.viewer)) throw new Error('Whisperer could not verify this browser’s private session. Sign in again.');
      acceptState(result);
      pollTimer = setTimeout(() => poll(), 2000);
      return true;
    } finally {
      if (epoch === authEpoch) { authPending = false; refreshControls(); }
    }
  }
  async function poll(schedule = true) {
    if (authPending) return;
    if (polling && pollingEpoch === authEpoch) return;
    polling = true;
    pollingEpoch = authEpoch;
    const epoch = authEpoch;
    try {
      const result = await api('/api/state');
      if (epoch !== authEpoch) return;
      acceptState(result);
    } catch (error) {
      if (epoch !== authEpoch) return;
      connected = false;
      if (error.status === 401) showLogin();
      else if (!signedIn) {
        $('boot-view').hidden = true;
        showLogin('Cannot reach Whisperer. Check that the server is running, then try again.');
      } else {
        renderConnection();
        renderSession();
        renderSuggestions();
        showNotice(`Connection interrupted. Last received state: ${time(lastSuccess)}. Reconnecting; displayed advice may be stale.`);
        refreshControls();
      }
    } finally {
      if (pollingEpoch === epoch) polling = false;
      if (signedIn && !authPending && epoch === authEpoch) { clearTimeout(pollTimer); pollTimer = setTimeout(() => poll(), 2000); }
    }
  }
  function showNotice(message) {
    $('notice').hidden = !message;
    if (message) setText('notice', message);
  }
  function renderConnection() {
    const node = $('connection-status');
    node.className = `connection ${connected ? 'online' : 'offline'}`;
    node.innerHTML = `<span class="status-dot"></span>${connected ? 'Panel online' : 'Panel reconnecting'}`;
    setText('last-sync', lastSuccess ? `Panel updated ${time(lastSuccess)}` : 'Waiting for first update');
    $('app-view').dataset.link = connected ? 'online' : 'offline';
  }
  function renderClients() {
    const fingerprint = JSON.stringify(state.clients.map(({ id, name }) => ({ id, name })));
    if (fingerprint !== clientsKey) {
      clientsKey = fingerprint;
      const selectedEditor = $('context-client').value;
      $('client-select').innerHTML = '<option value="">Choose a client</option>' + state.clients.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
      $('context-client').innerHTML = '<option value="">New client</option>' + state.clients.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
      if (state.clients.some((c) => c.id === selectedClientId)) $('client-select').value = selectedClientId;
      if (state.clients.some((c) => c.id === selectedEditor)) $('context-client').value = selectedEditor;
    }
    if (isActive()) {
      selectedClientId = state.session.clientId;
      $('client-select').value = selectedClientId;
    }
    if (!selectedClientId && state.clients.length === 1) {
      selectedClientId = state.clients[0].id;
      $('client-select').value = selectedClientId;
    }
    if (!state.clients.length) $('context-editor').open = true;
    setText('phone-label', state.capabilities.phoneConfigured ? (state.capabilities.phoneLabel || 'Listener line configured') : 'Listener line not configured');
  }
  function refreshControls() {
    const active = isActive();
    const available = signedIn && connected && !mutationPending && !authPending;
    $('arm-button').disabled = !available || active || !selectedClientId;
    $('client-select').disabled = active || mutationPending;
    $('duration').disabled = active || mutationPending;
    $('session-controls').hidden = !active;
    for (const node of $('session-controls').querySelectorAll('button')) node.disabled = !available;
    for (const id of ['steer-submit', 'steer-text', 'call-start-button', 'call-end-button', 'learn-beep', 'call-contact', 'confirm-end']) $(id).disabled = !available || !active;
    for (const node of $('context-form').querySelectorAll('button')) node.disabled = !available;
    for (const node of document.querySelectorAll('[data-suggestion]')) node.disabled = !available || !active;
    setText('toggle-suggestions', state.session?.pausedSuggestions ? 'Resume suggestions' : 'Pause suggestions');
    setText('toggle-listening', state.session?.pausedListening ? 'Resume listening' : 'Pause listening');
    if (!active || endConfirmFor !== state.session?.id) { $('end-confirm').hidden = true; endConfirmFor = null; }
  }
  function renderClock(id, detailId, value, fallback, detailFallback) {
    const stamp = millis(value);
    const live = stamp !== null && isActive();
    const stale = live && Date.now() - stamp > 30000;
    setText(id, stamp === null ? fallback : time(stamp));
    setText(detailId, stamp === null ? detailFallback : stale ? `Nothing for ${since(stamp)}` : ago(stamp));
    const stop = $(id).parentElement;
    stop.classList.toggle('stale', stale);
    stop.classList.toggle('fresh', live && !stale);
  }
  function renderSession() {
    const session = state.session;
    const current = client();
    const support = chatSupport();
    $('support-chat').parentElement.hidden = !desktopMode();
    setText('support-chat', current ? support.message || '' : 'Arming the listener does not start an idle chat. After you arm, say “Start live support” in the client’s dedicated Codex chat.');
    setText('session-title', session ? session.clientName || current?.name || 'Client session' : current?.name || 'Ready when you are.');
    const phase = session?.phase;
    const subtitles = { armed: 'Listener armed. Ready for the conference connection.', listening: 'Following the session. Advice stays private.', interrupted: 'The listener was interrupted. This session is still open.', ended: 'Listening ended. Follow the handback and resulting work below.' };
    setText('session-subtitle', subtitles[phase] || (state.clients.length ? 'Choose a client and arm the listener.' : 'Register the first client context below to begin.'));
    $('session-phase').className = `phase-badge ${esc(phase || '')}${session?.pausedListening && phase !== 'ended' ? ' paused' : ''}`;
    setText('session-phase', session?.pausedListening && phase !== 'ended' ? 'Listening paused' : label(phase || 'No active session'));
    renderClock('audio-clock', 'audio-detail', session?.audioThrough, 'Not received', phase === 'armed' ? 'Waiting for conference audio' : 'No audio received');
    renderClock('transcript-clock', 'transcript-detail', session?.transcriptThrough, 'Not available', 'No transcript yet');
    renderClock('reviewed-clock', 'reviewed-detail', session?.reviewedThrough, 'Not reviewed', 'No review yet');
    const deadline = millis(session?.deadlineAt);
    if (deadline && isActive()) {
      const remaining = Math.max(0, Math.floor((deadline - Date.now()) / 1000));
      setText('remaining-clock', remaining ? countdown(remaining) : 'Limit reached');
      setText('time-detail', `Until ${new Date(deadline).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`);
      $('remaining-clock').parentElement.classList.toggle('low', remaining < 300);
      document.querySelector('[data-control="extend"]').classList.toggle('nudge', remaining < 300);
    } else {
      $('remaining-clock').parentElement.classList.remove('low');
      document.querySelector('[data-control="extend"]').classList.remove('nudge');
      setText('remaining-clock', phase === 'ended' ? 'Ended' : '—');
      setText('time-detail', session?.startedAt ? `Started ${time(session.startedAt)}` : 'Not started');
    }
    let notice = '';
    if (!state.capabilities.phoneConfigured) notice = 'The phone listener is not configured. You can prepare client context; live audio is unavailable.';
    else if (!state.capabilities.workerConfigured) notice = 'Codex session support is not configured. Do not expect live suggestions yet.';
    if (phase === 'interrupted') notice = 'Listener interrupted. Audio may be missing; the session remains open. Check the connection before relying on live advice.';
    if (session?.pausedListening && isActive()) notice = 'Listening is paused. Capture and transcription are paused; this interval is a coverage gap.';
    showNotice(notice);
    const call = session?.activeCall;
    $('active-call').hidden = !call;
    if (call) {
      const contact = typeof call.contact === 'object' && call.contact ? [call.contact.name, call.contact.company].filter(Boolean).join(' · ') : readable(call.contact, 'Identity not confirmed');
      setHTML('active-call', `<span class="call-label">On a call</span><strong>${esc(contact || 'Identity not confirmed')}</strong><small>${esc(label(call.source || 'Source unconfirmed'))}, since ${esc(time(call.at))}</small>`);
    }
    const connectSignal = state.capabilities.connectSignal || '';
    setText('call-boundary-help', connectSignal.toLowerCase().startsWith('manual') ? 'After a real connect beep, press Learn within two seconds. Until calibrated, mark call starts here. Call ends remain manual.' : 'Calibrated acoustic matches mark provisional starts, with identity unknown. Correct boundaries here and mark call ends.');
    const worker = session?.worker;
    const workerMessage = desktopMode() ? support.message : worker?.message || (!state.capabilities.workerConfigured ? 'Live reasoning is unavailable until Codex support is configured.' : (worker?.status ? `Codex: ${label(worker.status)}` : 'Codex status will appear when the session starts.'));
    setText('worker-status', workerMessage);
    $('worker-status').classList.toggle('warning', !state.capabilities.workerConfigured || desktopMode() && !support.active || ['error', 'unavailable', 'behind', 'blocked'].includes(worker?.status));
    const view = $('app-view');
    view.dataset.phase = session ? (phase || 'unknown') : 'idle';
    view.dataset.mode = desktopMode() ? 'desktop' : 'worker';
    view.dataset.support = support.active ? 'active' : 'inactive';
    view.dataset.handoff = session?.handoff ? 'present' : 'none';
    $('toggle-suggestions').classList.toggle('resume', Boolean(session?.pausedSuggestions));
    $('toggle-listening').classList.toggle('resume', Boolean(session?.pausedListening));
  }
  function sourceLabel(id) {
    const sources = client()?.context?.sources || [];
    const source = sources.find((s) => s.id === id || s.label === id);
    return source?.label || readable(id, 'Source');
  }
  function cueMarkup(cue, secondary = false, earlier = false) {
    const expiry = millis(cue.expiresAt);
    const pinned = cue.status === 'pinned';
    const expired = expiry !== null && expiry <= Date.now();
    const past = expired || earlier;
    const when = past ? (pinned ? 'Pinned earlier' : 'Earlier suggestion') : expiry ? `Until ${time(expiry)}` : '';
    const size = secondary ? ' small' : '';
    return `<article class="${secondary ? 'secondary-cue' : 'cue'}${past ? ' is-earlier' : ''}"><div class="cue-kind"><span>${esc(label(cue.kind || 'Suggestion'))}${pinned && !past ? '<span class="cue-flag">Pinned</span>' : ''}</span><span class="cue-time">${esc(when)}</span></div><h3>${esc(cue.text)}</h3>${cue.reason ? `<p class="cue-reason">${esc(cue.reason)}</p>` : ''}${Array.isArray(cue.sourceIds) && cue.sourceIds.length ? `<div class="cue-sources">${cue.sourceIds.map((id) => `<span class="source-tag">${esc(sourceLabel(id))}</span>`).join('')}</div>` : ''}<div class="cue-actions"><button class="button ${secondary ? 'subtle small' : 'primary'}" data-suggestion="${esc(cue.id)}" data-status="handled" type="button">Handled</button><button class="button subtle${size} ${pinned ? 'pinned' : ''}" data-suggestion="${esc(cue.id)}" data-status="pinned" type="button" ${pinned ? 'aria-pressed="true"' : 'aria-pressed="false"'}>Pin for later</button><button class="button subtle${size}" data-suggestion="${esc(cue.id)}" data-status="dismissed" type="button">Dismiss</button></div></article>`;
  }
  function renderSuggestions() {
    const session = state.session;
    const all = Array.isArray(session?.suggestions) ? session.suggestions : [];
    const available = all.filter((cue) => !['handled', 'dismissed', 'retired', 'expired'].includes(cue.status));
    const current = available.filter((cue) => { const expiry = millis(cue.expiresAt); return cue.status !== 'pinned' && (expiry === null || expiry > Date.now()); });
    const support = chatSupport();
    const canAdvise = connected && support.active && session && !['ended', 'interrupted'].includes(session.phase) && !session.pausedSuggestions && !session.pausedListening;
    const usable = canAdvise ? current : [];
    const primary = usable[0];
    // Pinned notes stay reachable when advice is suspended or the session has ended.
    // They are listed as earlier notes and are never promoted to the main cue.
    const pinned = available.filter((cue) => cue.status === 'pinned');
    const paused = Boolean(session?.pausedSuggestions || session?.pausedListening);
    const chatIdle = desktopMode() && isActive() && !support.active;
    setText('suggestion-state', !connected ? 'Connection lost' : paused ? 'Paused' : session?.phase === 'interrupted' ? 'Interrupted' : chatIdle ? 'Chat not active' : primary ? 'For this moment' : session?.phase === 'armed' ? 'Armed, waiting for audio' : isActive() ? 'Listening for relevance' : session?.phase === 'ended' ? 'Session ended' : 'Standing by');
    // tone drives the look of the stage: cue | quiet | waiting | next | paused | attention | ended | idle
    let tone = 'cue';
    $('primary-cue').classList.toggle('empty', !primary);
    if (primary) setHTML('primary-cue', cueMarkup(primary));
    else {
      let heading = 'A quiet place for useful advice.';
      let body = 'Suggestions appear when there is something worth acting on.';
      tone = session ? 'quiet' : 'idle';
      if (session?.pausedListening) { heading = 'Listening is paused.'; body = 'Resume listening to receive current advice. The paused interval remains visible as a gap.'; tone = 'paused'; }
      else if (session?.pausedSuggestions) { heading = 'Suggestions are paused.'; body = 'Resume when you want advice again. Listening has its own control.'; tone = 'paused'; }
      else if (session?.phase === 'armed') { heading = 'Ready for the conversation.'; body = 'Waiting for audio and Codex review. Nothing to act on yet.'; tone = 'waiting'; }
      else if (session?.phase === 'interrupted') { heading = 'Waiting for the listener.'; body = 'The connection was interrupted. Previously received advice may no longer be current.'; tone = 'attention'; }
      else if (session?.phase === 'ended') { heading = 'The session has ended.'; body = 'The debrief and follow-through section shows what happens next.'; tone = 'ended'; }
      else if (session?.phase === 'listening') { heading = 'Following the conversation.'; body = 'No current suggestion. Quiet is useful too.'; tone = 'quiet'; }
      if (!state.capabilities.workerConfigured && session) { heading = 'Codex support is unavailable.'; body = 'Audio status alone does not mean the session has been reviewed.'; tone = 'attention'; }
      if (chatIdle) { heading = 'Start support in your Codex chat.'; body = support.message; tone = session.phase === 'armed' && !paused ? 'next' : 'attention'; }
      if (!connected) { heading = 'Reconnecting to Whisperer.'; body = 'Live advice is suspended until the panel has current session state.'; tone = 'attention'; }
      setHTML('primary-cue', `<h3>${esc(heading)}</h3><p>${esc(body)}</p>`);
    }
    $('app-view').dataset.advice = tone;
    const arrived = Boolean(primary) && primary.id !== lastPrimaryId;
    lastPrimaryId = primary ? primary.id : null;
    $('primary-cue').classList.toggle('arrived', arrived);
    const extra = usable.slice(1, 3);
    const more = [...extra, ...pinned];
    $('other-cues').hidden = !more.length;
    if (more.length) {
      const parts = [];
      if (extra.length) parts.push(`${extra.length} more ${extra.length === 1 ? 'suggestion' : 'suggestions'}`);
      if (pinned.length) parts.push(`${pinned.length} pinned ${pinned.length === 1 ? 'note' : 'notes'}`);
      setText('other-cues-label', parts.join(' and '));
      setHTML('other-cues-list', [...extra.map((cue) => cueMarkup(cue, true)), ...pinned.map((cue) => cueMarkup(cue, true, true))].join(''));
    }
  }
  function renderTranscript() {
    const entries = Array.isArray(state.session?.transcript) ? state.session.transcript : [];
    setText('transcript-count', entries.length);
    setHTML('transcript-list', entries.length ? entries.map((entry) => `<article class="transcript-entry"><div class="entry-meta"><strong>${esc(entry.speaker || 'Speaker uncertain')}</strong><span>${esc(time(entry.at))}</span>${entry.callId ? `<span>Call ${esc(entry.callId)}</span>` : '<span>Session</span>'}</div><p>${esc(entry.text)}</p></article>`).join('') : '<p class="empty-line">No transcript yet.</p>', true);
    const steering = Array.isArray(state.session?.steering) ? state.session.steering : [];
    setHTML('steering-list', steering.length ? steering.map((entry) => `<article class="steer-entry"><div class="entry-meta"><strong>${esc(entry.by || 'Team')}</strong><span>${esc(time(entry.at))}</span></div><p>${esc(entry.text)}</p></article>`).join('') : '<p class="empty-line">A question, correction, or change of focus. Both of you see it here.</p>', true);
  }
  function renderContext() {
    const current = client();
    const context = current?.context;
    const version = context?.version ? String(context.version) : '';
    setText('context-version', version ? (version.length > 12 ? version.slice(0, 8) : `v${version}`) : 'Not loaded');
    $('context-version').title = version ? `Context version: ${version}` : '';
    if (!current) {
      setHTML('context-summary', '<p class="muted">Select or register the client’s context before the session.</p>');
      return;
    }
    const sources = Array.isArray(context?.sources) ? context.sources : [];
    const versionMismatch = state.session?.clientContextVersion && context?.version && state.session.clientContextVersion !== context.version;
    setHTML('context-summary', `<div class="context-line"><span>${esc(current.name)}</span><span>${esc(context?.updatedAt ? dateTime(context.updatedAt) : 'Update time unknown')}</span></div>${versionMismatch ? `<p class="handoff-warning">Client context has changed. This session is bound to version ${esc(state.session.clientContextVersion)}.</p>` : ''}<div class="context-text" tabindex="0" role="group" aria-label="Working context text">${esc(context?.text || 'No working context loaded.')}</div><div class="context-links">${current.claudeUrl ? link(current.claudeUrl, 'Open dedicated Claude conversation') : '<span class="muted">Claude conversation not bound</span>'}${sources.filter((source) => !current.claudeUrl || source.url !== current.claudeUrl).map((source) => link(source.url, source.label || source.url)).join('')}</div>`);
  }
  function renderHandoff() {
    $('invite-alex').hidden = viewerName === 'Alex';
    $('handoff-download').hidden = state.session?.phase !== 'ended';
    const handoff = state.session?.handoff;
    const status = handoff?.status || 'not-started';
    setText('handoff-status', label(status));
    $('handoff-status').className = `status-chip ${['pending', 'pending-summary', 'queued', 'blocked', 'failed', 'awaiting-acknowledgment'].includes(status) ? 'warn' : ['acknowledged', 'verified', 'complete', 'completed'].includes(status) ? 'success' : ''}`;
    if (!handoff) {
      setHTML('handoff-body', '<p class="muted">After the session, follow the handback and resulting work here.</p>');
      return;
    }
    let explanation = '';
    if (['pending', 'pending-summary', 'queued', 'not-started', 'not_started'].includes(status)) explanation = 'The handback has not been confirmed delivered to Claude.';
    else if (status === 'delivered') explanation = 'Delivered to Claude. Incorporation and follow-up completion are separate checks.';
    else if (status === 'acknowledged') explanation = 'Claude acknowledged the handback. Follow-up actions may still be in progress.';
    else if (['failed', 'blocked'].includes(status)) explanation = 'The handback needs attention. It is not complete.';
    const actions = Array.isArray(handoff.actions) ? handoff.actions : [];
    setHTML('handoff-body', `${explanation ? `<p class="handoff-warning">${esc(explanation)}</p>` : ''}${handoff.summary ? `<p class="handoff-summary">${esc(readable(handoff.summary, 'Summary available in the client chat.'))}</p>` : '<p class="muted">The session summary is not available yet.</p>'}${actions.length ? `<ul class="action-list">${actions.map((action) => typeof action === 'string' ? `<li class="action-item"><strong>${esc(action)}</strong></li>` : `<li class="action-item"><div class="action-top"><strong>${esc(action.title || action.text || action.description || 'Follow-up action')}</strong><span class="status-chip">${esc(label(action.status || 'Pending'))}</span></div>${action.owner || action.message || action.reason ? `<small>${esc([action.owner, action.message || action.reason].filter(Boolean).join(' · '))}</small>` : ''}${action.url ? `<small>${link(action.url, 'View result')}</small>` : ''}</li>`).join('')}</ul>` : ''}`);
    if (state.session?.phase === 'ended' && handoffOpenedFor !== state.session.id) { $('handoff-details').open = true; handoffOpenedFor = state.session.id; }
  }
  function renderGaps() {
    const gaps = Array.isArray(state.session?.gaps) ? state.session.gaps : [];
    $('gaps-details').hidden = !gaps.length;
    setText('gap-count', gaps.length);
    setHTML('gaps-list', gaps.map((gap) => typeof gap === 'string' ? `<p class="gap">${esc(gap)}</p>` : `<p class="gap"><strong>${esc(gap.reason || gap.type || 'Coverage gap')}</strong>${gap.at || gap.startedAt ? ` · ${esc(time(gap.at || gap.startedAt))}` : ''}${gap.endedAt ? `–${esc(time(gap.endedAt))}` : ''}${gap.message ? `<br>${esc(gap.message)}` : ''}</p>`).join(''));
  }
  function render() {
    renderConnection(); renderClients(); renderSession(); renderSuggestions(); renderTranscript(); renderContext(); renderHandoff(); renderGaps(); refreshControls();
  }
  function fillContextEditor(id) {
    const current = state.clients.find((c) => c.id === id);
    $('context-name').value = current?.name || '';
    $('context-claude').value = current?.claudeUrl || '';
    $('context-text').value = current?.context?.text || '';
    $('context-sources').value = (current?.context?.sources || []).map((source) => `${source.label || 'Source'} | ${source.url || ''}`).join('\n');
    editorDirty = false;
    setText('context-save-note', current && isActive() && current.id === state.session.clientId ? 'This client is in an active session. Use shared direction for corrections; save replacement context after ending.' : current ? `Editing ${current.name}. Changes apply to the next session.` : 'Saving context does not start a session.');
  }

  $('sign-out').addEventListener('click', async () => {
    if (authPending) return;
    authPending = true;
    const button = $('sign-out');button.disabled = true;
    authEpoch++;clearTimeout(pollTimer);
    refreshControls();
    try {
      await api('/api/logout', {});
      viewerName = '';
      state = { clients: [], session: null, capabilities: {} };
      showLogin('Signed out of this browser.');
    } catch (error) {
      toast(error.message || 'Sign-out was not confirmed. Try again.', true);
      pollTimer = setTimeout(() => poll(), 2000);
    } finally { authPending = false; button.disabled = false; refreshControls(); }
  });
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (authPending) return;
    const button = event.submitter || $('login-form').querySelector('button[type="submit"]');
    button.disabled = true;
    setText('login-error', '');
    try {
      const name = $('login-name').value;
      await signIn('/api/login', { token: $('login-token').value.trim(), name });
    } catch (error) { showLogin(error.message || 'Unable to sign in.'); }
    finally { $('login-token').value = ''; button.disabled = false; }
  });
  $('client-select').addEventListener('change', () => { selectedClientId = $('client-select').value; renderContext(); renderSession(); refreshControls(); });
  $('session-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selectedClientId || isActive()) return;
    await mutate('/api/sessions', { clientId: selectedClientId, durationMinutes: Number($('duration').value) }, 'Listener armed.');
  });
  $('toggle-suggestions').addEventListener('click', () => control(state.session?.pausedSuggestions ? 'resume-suggestions' : 'pause-suggestions'));
  $('toggle-listening').addEventListener('click', () => control(state.session?.pausedListening ? 'resume-listening' : 'pause-listening'));
  document.querySelector('[data-control="extend"]').addEventListener('click', () => control('extend', { durationMinutes: 30 }, 'Session extended by 30 minutes.'));
  $('end-session').addEventListener('click', () => { endConfirmFor = state.session?.id; $('end-confirm').hidden = false; });
  $('cancel-end').addEventListener('click', () => { endConfirmFor = null; $('end-confirm').hidden = true; });
  $('confirm-end').addEventListener('click', async () => { if (await control('end', {}, 'Session ended. Handback status appears below.')) { endConfirmFor = null; $('end-confirm').hidden = true; } });
  document.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-suggestion]');
    if (!button || button.disabled) return;
    await control('suggestion', { suggestionId: button.dataset.suggestion, status: button.dataset.status });
  });
  $('steer-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = $('steer-text').value.trim();
    if (!text) return;
    if (await control('steer', { text })) $('steer-text').value = '';
  });
  $('call-start-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const contact = $('call-contact').value.trim();
    if (await control('call-start', contact ? { contact } : {}, 'Call start marked.')) $('call-contact').value = '';
  });
  $('call-end-button').addEventListener('click', () => control('call-end', {}, 'Call end marked.'));
  $('invite-alex').addEventListener('click', async () => {
    if (authPending || !signedIn) return;
    try {
      const result = await api('/api/invite', { name: 'Alex' });
      await navigator.clipboard.writeText(result.url);toast('Alex’s single-use sign-in link copied. It expires in five minutes.');
    } catch(error) { if (error.status === 401) showLogin('Your session expired. Sign in again.'); else toast(error.message,true); }
  });
  $('handoff-download').href = '#handback';
  $('handoff-download').addEventListener('click', async (event) => {
    event.preventDefault();
    if (handoffPending || authPending || !signedIn || state.session?.phase !== 'ended') return;
    const epoch = authEpoch, sessionId = state.session.id;
    handoffPending = true;
    $('handoff-download').setAttribute('aria-busy', 'true');
    try {
      const { blob, filename } = await api('/api/handoff', undefined, true);
      if (epoch !== authEpoch || !signedIn || state.session?.id !== sessionId) return;
      const url = URL.createObjectURL(blob), anchor = document.createElement('a');
      anchor.href = url; anchor.download = filename;
      document.body.append(anchor); anchor.click(); anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (error) {
      if (epoch !== authEpoch) return;
      if (error.status === 401) showLogin('Your session expired. Sign in again.');
      else toast(error.message || 'Unable to download the handback.', true);
    } finally { handoffPending = false; $('handoff-download').removeAttribute('aria-busy'); }
  });
  $('learn-beep').addEventListener('click', () => control('calibrate-beep', {}, 'Connect beep learned. Future acoustic matches are provisional call starts.'));
  $('transcript-latest').addEventListener('click', () => { $('transcript-list').scrollTop = $('transcript-list').scrollHeight; });
  $('manage-context').addEventListener('click', () => {
    const editor = $('context-editor');
    editor.open = true;
    if (!editorDirty) { $('context-client').value = selectedClientId; fillContextEditor(selectedClientId); }
    editor.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    $('context-name').focus({ preventScroll: true });
  });
  $('context-form').addEventListener('input', () => { editorDirty = true; });
  $('context-client').addEventListener('change', () => fillContextEditor($('context-client').value));
  $('context-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = $('context-name').value.trim();
    const claudeUrl = $('context-claude').value.trim();
    const contextText = $('context-text').value.trim();
    let url;
    try { url = new URL(claudeUrl); } catch { toast('Enter the exact Claude conversation URL.', true); return; }
    if (!['https:', 'http:'].includes(url.protocol) || !(url.hostname === 'claude.ai' || url.hostname.endsWith('.claude.ai')) || !/^\/(?:chat|cowork)\/[^/]+/.test(url.pathname)) {
      toast('Use the exact claude.ai/chat/… or claude.ai/cowork/… conversation link.', true); return;
    }
    const existingId = $('context-client').value;
    const slug = name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
    const newId = slug ? (/^[a-z]/.test(slug) ? slug : `client-${slug}`.slice(0, 64)) : `client-${Date.now().toString(36)}`;
    const id = existingId || newId;
    if (!existingId && state.clients.some((c) => c.id === id)) { toast('This client already exists. Select it under “Context to edit”.', true); return; }
    const sources = $('context-sources').value.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
      const split = line.indexOf('|');
      return split < 0 ? { label: line, url: line } : { label: line.slice(0, split).trim() || 'Source', url: line.slice(split + 1).trim() };
    });
    if (!sources.some((source) => source.url === claudeUrl)) sources.unshift({ label: 'Dedicated Claude conversation', url: claudeUrl });
    if (await mutate('/api/clients', { id, name, claudeUrl, contextText, sources }, 'Client context saved.')) {
      editorDirty = false;
      selectedClientId = isActive() ? state.session.clientId : id;
      $('client-select').value = selectedClientId;
      $('context-client').value = id;
      setText('context-save-note', 'Saved. Context is ready for a new session.');
      renderContext(); renderSession(); refreshControls();
    }
  });
  $('steer-text').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) { event.preventDefault(); $('steer-form').requestSubmit(); }
  });
  document.addEventListener('click', (event) => {
    const menu = $('account-menu');
    if (menu.open && (!menu.contains(event.target) || event.target.closest('.account-menu button'))) menu.open = false;
  });
  document.addEventListener('keydown', (event) => {
    const menu = $('account-menu');
    if (event.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary').focus(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && signedIn) { clearTimeout(pollTimer); poll(); }
  });
  window.addEventListener('online', () => { if (signedIn) poll(); });
  const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket');
  if (ticket) {
    history.replaceState(null, '', location.pathname);
    signIn('/api/exchange', { ticket }).catch(error => showLogin(error.message || 'Unable to open this sign-in link.'));
  } else poll();
})();
