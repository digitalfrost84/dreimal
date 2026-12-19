'use strict';

const invoke = window.__TAURI__.core.invoke;

const els = {
  form: document.getElementById('settings-form'),
  localPanel: document.getElementById('local-panel'),
  remotePanel: document.getElementById('remote-panel'),
  localUnavailable: document.getElementById('local-unavailable'),
  localUnpairedBox: document.getElementById('local-unpaired-box'),
  localPairedBox: document.getElementById('local-paired-box'),
  localStatusBadge: document.getElementById('local-status-badge'),
  pairPhaseBadge: document.getElementById('pair-phase-badge'),
  pairQrWrap: document.getElementById('pair-qr-wrap'),
  pairQrImg: document.getElementById('pair-qr-img'),
  pairEmojiWrap: document.getElementById('pair-emoji-wrap'),
  pairEmojis: document.getElementById('pair-emojis'),
  pairProgressWrap: document.getElementById('pair-progress-wrap'),
  pairProgressText: document.getElementById('pair-progress-text'),
  startPairBtn: document.getElementById('start-pair-btn'),
  cancelPairBtn: document.getElementById('cancel-pair-btn'),
  resetLocalBtn: document.getElementById('reset-local-btn'),
  serverUrl: document.getElementById('server-url'),
  token: document.getElementById('webgui-token'),
  tokenBadge: document.getElementById('token-badge'),
  clearTokenBtn: document.getElementById('clear-token-btn'),
  notificationsEnabled: document.getElementById('notifications-enabled'),
  showPreview: document.getElementById('show-preview'),
  notificationSound: document.getElementById('notification-sound'),
  autostartEnabled: document.getElementById('autostart-enabled'),
  testBtn: document.getElementById('test-btn'),
  saveBtn: document.getElementById('save-btn'),
  openChatBtn: document.getElementById('open-chat-btn'),
  feedback: document.getElementById('feedback'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
};

let stateSnap = {
  mode: 'remote',
  localBundleAvailable: false,
  localPaired: false,
  localRunning: false,
  hasToken: false,
};

let pairPollTimer = null;

function setFeedback(kind, message) {
  if (!message) {
    els.feedback.hidden = true;
    els.feedback.textContent = '';
    delete els.feedback.dataset.kind;
    return;
  }
  els.feedback.hidden = false;
  els.feedback.dataset.kind = kind;
  els.feedback.textContent = message;
}

function getSelectedMode() {
  const checked = document.querySelector('input[name="conn-mode"]:checked');
  return checked ? checked.value : 'remote';
}

function setSelectedMode(mode) {
  const input = document.querySelector(`input[name="conn-mode"][value="${mode}"]`);
  if (input) input.checked = true;
  renderModePanels();
}

function getSelectedIdleMode() {
  const checked = document.querySelector('input[name="idle-mode"]:checked');
  return checked ? checked.value : 'unload_webview';
}

function setSelectedIdleMode(mode) {
  const input = document.querySelector(`input[name="idle-mode"][value="${mode}"]`);
  if (input) input.checked = true;
}

function normalizeServerUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    s = /^(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(s) ? `http://${s}` : `https://${s}`;
  }
  return s.replace(/\/+$/, '');
}

function validateRemoteUrl(raw) {
  const normalized = normalizeServerUrl(raw);
  if (!normalized) return { ok: false, normalized: '', error: 'Bitte gib die Server-URL ein (z. B. https://server.example:18820).' };
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, normalized, error: 'Server-URL muss mit https:// oder http:// beginnen.' };
    }
    return { ok: true, normalized, error: '' };
  } catch {
    return { ok: false, normalized, error: 'Ungültige Server-URL — bitte Format https://host:port prüfen.' };
  }
}

function renderModePanels() {
  const mode = getSelectedMode();
  const isLocal = mode === 'local';

  els.localPanel.hidden = !isLocal;
  els.remotePanel.hidden = isLocal;
  els.testBtn.hidden = isLocal;

  if (isLocal) {
    els.localUnavailable.hidden = stateSnap.localBundleAvailable;
    els.localUnpairedBox.hidden = !stateSnap.localBundleAvailable || stateSnap.localPaired;
    els.localPairedBox.hidden = !stateSnap.localBundleAvailable || !stateSnap.localPaired;
    els.localStatusBadge.textContent = stateSnap.localRunning
      ? 'Lokaler Core aktiv'
      : 'Gekoppelt';
    els.saveBtn.disabled = !stateSnap.localBundleAvailable || !stateSnap.localPaired;
  } else {
    els.saveBtn.disabled = false;
  }

  const canOpenDirectly =
    (stateSnap.mode === 'remote' && stateSnap.hasToken) ||
    (stateSnap.mode === 'local' && stateSnap.localPaired);
  els.openChatBtn.hidden = !canOpenDirectly;
}

function updateTokenUi(saved) {
  stateSnap.hasToken = Boolean(saved);
  els.tokenBadge.hidden = !stateSnap.hasToken;
  els.clearTokenBtn.hidden = !stateSnap.hasToken;
  els.token.placeholder = stateSnap.hasToken
    ? 'Leer lassen, um gespeichertes Token zu behalten'
    : 'webgui-Token einfügen…';
}

function updateStatusUi(status) {
  els.statusDot.dataset.state = status.connectionState || 'disconnected';
  const modeTag = status.mode === 'local' ? 'Lokal' : 'Remote';
  const labels = {
    connected: `Verbunden (${modeTag}${status.displayName ? ` · ${status.displayName}` : ''})`,
    connecting: `Verbinde (${modeTag})…`,
    auth_failed: 'Token abgelehnt (401/403)',
    disconnected: 'Nicht verbunden',
  };
  els.statusText.textContent = labels[status.connectionState] || 'Nicht verbunden';
}

function setBusy(busy) {
  els.testBtn.disabled = busy;
  els.clearTokenBtn.disabled = busy;
  els.resetLocalBtn.disabled = busy;
  if (busy) {
    els.saveBtn.disabled = true;
  } else {
    renderModePanels();
  }
}

function stopPairPolling() {
  if (pairPollTimer !== null) {
    clearInterval(pairPollTimer);
    pairPollTimer = null;
  }
}

function renderPairingStatus(p) {
  const phaseLabels = {
    idle: 'Nicht gekoppelt',
    initializing: 'Starte Kopplung…',
    'waiting-for-handshake': 'Warte auf QR-Scan…',
    nominated: 'Emojis bestätigen',
    'waiting-for-password': 'Richte Speicher ein…',
    finishing: 'Synchronisiere Kontakte…',
    paired: 'Gekoppelt!',
    error: 'Fehler',
  };
  els.pairPhaseBadge.textContent = phaseLabels[p.phase] || p.phase;

  const active =
    p.phase !== 'idle' && p.phase !== 'paired' && p.phase !== 'error';
  els.startPairBtn.hidden = active;
  els.cancelPairBtn.hidden = !active;

  if (p.qrDataUri) {
    els.pairQrImg.src = p.qrDataUri;
    els.pairQrWrap.hidden = false;
  } else {
    els.pairQrWrap.hidden = true;
  }

  if (Array.isArray(p.emojis) && p.emojis.length > 0) {
    els.pairEmojis.textContent = p.emojis.join(' ');
    els.pairEmojiWrap.hidden = false;
  } else {
    els.pairEmojiWrap.hidden = true;
  }

  if (p.phase === 'initializing' || p.phase === 'waiting-for-password' || p.phase === 'finishing') {
    els.pairProgressText.textContent = phaseLabels[p.phase];
    els.pairProgressWrap.hidden = false;
  } else {
    els.pairProgressWrap.hidden = true;
  }

  if (p.phase === 'error' && p.error) {
    stopPairPolling();
    setFeedback('error', p.error);
  }

  if (p.isPaired && p.phase === 'paired') {
    stopPairPolling();
    stateSnap.localPaired = true;
    renderModePanels();
    setFeedback('ok', 'Kopplung erfolgreich! Starte lokalen Dreimal-Dienst…');
    void submitSettingsForm();
  }
}

async function pollPairOnce() {
  try {
    const status = await invoke('poll_local_pairing');
    renderPairingStatus(status);
  } catch (err) {
    stopPairPolling();
    setFeedback('error', String(err));
  }
}

async function loadState() {
  try {
    const data = await invoke('get_settings_state');
    stateSnap = {
      mode: data.mode || 'remote',
      localBundleAvailable: Boolean(data.localBundleAvailable),
      localPaired: Boolean(data.localPaired),
      localRunning: Boolean(data.localRunning),
      hasToken: Boolean(data.hasToken),
    };
    els.serverUrl.value = data.serverUrl || '';
    setSelectedIdleMode(data.idleMode || 'unload_webview');
    els.notificationsEnabled.checked = Boolean(data.notificationsEnabled);
    els.showPreview.checked = Boolean(data.showPreview);
    els.notificationSound.checked = Boolean(data.notificationSound);
    els.autostartEnabled.checked = Boolean(data.autostartEnabled);
    updateTokenUi(data.hasToken);
    updateStatusUi(data);

    // On a brand-new install with no saved remote token and bundled core available,
    // default the UI tab to Local so the user immediately sees the zero-server option.
    const initialTab =
      !data.hasToken && !data.localPaired && data.localBundleAvailable
        ? 'local'
        : stateSnap.mode;
    setSelectedMode(initialTab);
  } catch (err) {
    setFeedback('error', `Konnte Einstellungen nicht laden: ${String(err)}`);
  }
}

for (const radio of document.querySelectorAll('input[name="conn-mode"]')) {
  radio.addEventListener('change', () => {
    setFeedback('', '');
    renderModePanels();
  });
}

els.startPairBtn.addEventListener('click', async () => {
  setFeedback('', '');
  els.startPairBtn.disabled = true;
  try {
    const status = await invoke('start_local_pairing');
    renderPairingStatus(status);
    stopPairPolling();
    pairPollTimer = setInterval(() => void pollPairOnce(), 450);
  } catch (err) {
    setFeedback('error', String(err));
  } finally {
    els.startPairBtn.disabled = false;
  }
});

els.cancelPairBtn.addEventListener('click', async () => {
  stopPairPolling();
  try {
    await invoke('cancel_local_pairing');
  } catch {
    // ignore
  }
  renderPairingStatus({ phase: 'idle', qrDataUri: null, emojis: [], error: null, isPaired: false });
});

const confirmDialogEl = document.getElementById('confirm-dialog');
const confirmTitleEl = document.getElementById('confirm-title');
const confirmDescEl = document.getElementById('confirm-desc');
const confirmOkEl = document.getElementById('confirm-ok');
const confirmCancelEl = document.getElementById('confirm-cancel');

function openConfirmDialog({ title, desc, okLabel }) {
  if (!confirmDialogEl) return Promise.resolve(false);
  return new Promise((resolve) => {
    if (confirmTitleEl) confirmTitleEl.textContent = title;
    if (confirmDescEl) confirmDescEl.textContent = desc;
    if (confirmOkEl) confirmOkEl.textContent = okLabel;
    confirmDialogEl.returnValue = '';
    confirmDialogEl.addEventListener(
      'close',
      () => {
        const confirmed = confirmDialogEl.returnValue === 'confirm';
        confirmDialogEl.returnValue = '';
        resolve(confirmed);
      },
      { once: true },
    );
    if (!confirmDialogEl.open) confirmDialogEl.showModal();
    confirmCancelEl?.focus();
  });
}

els.resetLocalBtn.addEventListener('click', async () => {
  const confirmed = await openConfirmDialog({
    title: 'Lokales Profil löschen',
    desc: 'Lokales Threema-Profil und lokale Datenbank auf diesem PC unwiderruflich löschen?',
    okLabel: 'Profil & Datenbank löschen',
  });
  if (!confirmed) return;
  stopPairPolling();
  setFeedback('', '');
  setBusy(true);
  try {
    const data = await invoke('reset_local_profile');
    stateSnap.localPaired = Boolean(data.localPaired);
    stateSnap.localRunning = Boolean(data.localRunning);
    updateStatusUi(data);
    renderPairingStatus({ phase: 'idle', qrDataUri: null, emojis: [], error: null, isPaired: false });
    renderModePanels();
    setFeedback('ok', 'Lokales Profil wurde entfernt. Du kannst jetzt neu koppeln oder Remote nutzen.');
  } catch (err) {
    setFeedback('error', String(err));
  } finally {
    setBusy(false);
  }
});

els.testBtn.addEventListener('click', async () => {
  setFeedback('', '');
  const urlCheck = validateRemoteUrl(els.serverUrl.value);
  if (!urlCheck.ok) {
    setFeedback('error', urlCheck.error);
    els.serverUrl.setAttribute('aria-invalid', 'true');
    els.serverUrl.focus();
    return;
  }
  els.serverUrl.setAttribute('aria-invalid', 'false');
  els.serverUrl.value = urlCheck.normalized;
  setBusy(true);
  try {
    const res = await invoke('test_connection', {
      serverUrl: urlCheck.normalized,
      token: els.token.value.trim() || null,
    });
    setFeedback(
      'ok',
      `Verbindung OK — Profil: ${res.displayName || res.profile} (Scope: ${res.scope}, Status: ${res.state})`,
    );
  } catch (err) {
    setFeedback('error', String(err));
  } finally {
    setBusy(false);
  }
});

els.clearTokenBtn.addEventListener('click', async () => {
  const confirmed = await openConfirmDialog({
    title: 'Token entfernen',
    desc: 'Gespeichertes Token aus dem Windows-Tresor entfernen? Das geöffnete Chat-Fenster wird dabei geschlossen.',
    okLabel: 'Token entfernen',
  });
  if (!confirmed) return;
  setFeedback('', '');
  setBusy(true);
  try {
    await invoke('clear_saved_token');
    els.token.value = '';
    updateTokenUi(false);
    updateStatusUi({ mode: 'remote', connectionState: 'disconnected' });
    renderModePanels();
    setFeedback('ok', 'Gespeichertes Token wurde aus dem Windows-Tresor entfernt.');
  } catch (err) {
    setFeedback('error', String(err));
  } finally {
    setBusy(false);
  }
});

els.openChatBtn.addEventListener('click', async () => {
  setFeedback('', '');
  setBusy(true);
  try {
    await invoke('open_main_window', { chatId: null });
  } catch (err) {
    setFeedback('error', String(err));
  } finally {
    setBusy(false);
  }
});

async function submitSettingsForm() {
  setFeedback('', '');
  const mode = getSelectedMode();
  const rawToken = els.token.value.trim();
  let serverUrl = els.serverUrl.value.trim();

  if (mode === 'remote') {
    const urlCheck = validateRemoteUrl(serverUrl);
    if (!urlCheck.ok) {
      setFeedback('error', urlCheck.error);
      els.serverUrl.setAttribute('aria-invalid', 'true');
      els.serverUrl.focus();
      return;
    }
    els.serverUrl.setAttribute('aria-invalid', 'false');
    serverUrl = urlCheck.normalized;
    els.serverUrl.value = serverUrl;

    if (!stateSnap.hasToken && !rawToken) {
      setFeedback('error', 'Bitte gib dein Anmelde-Token ein.');
      els.token.setAttribute('aria-invalid', 'true');
      els.token.focus();
      return;
    }
    els.token.setAttribute('aria-invalid', 'false');
  }

  setBusy(true);
  try {
    const res = await invoke('save_settings', {
      input: {
        mode,
        serverUrl,
        token: rawToken || null,
        idleMode: getSelectedIdleMode(),
        notificationsEnabled: els.notificationsEnabled.checked,
        showPreview: els.showPreview.checked,
        notificationSound: els.notificationSound.checked,
        autostartEnabled: els.autostartEnabled.checked,
      },
    });
    els.token.value = '';
    stateSnap.mode = res.mode;
    stateSnap.localPaired = Boolean(res.localPaired);
    stateSnap.localRunning = Boolean(res.localRunning);
    updateTokenUi(res.hasToken);
    updateStatusUi(res);
    renderModePanels();
    setFeedback('ok', 'Verbunden — Chat-Fenster wird geöffnet…');
  } catch (err) {
    setFeedback('error', String(err));
  } finally {
    setBusy(false);
  }
}

els.form.addEventListener('submit', (ev) => {
  ev.preventDefault();
  void submitSettingsForm();
});

void loadState();
