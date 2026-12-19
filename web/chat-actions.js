// Deep UI module for Threema 2.0 chat-level actions:
// Sidebar context/long-press popover (Pin, Archive, Mark Read, Clear, Delete),
// outgoing typing indicator throttle, full-text message search panel, and
// opt-in browser Web Notifications.
//
// Zero innerHTML — strict CSP + Trusted Types compliant.

import { setEmojifiedText } from './emoji-render.js';

const NOTIF_PREF_KEY = 'threema.webNotifications.v1';

function installDialogFallback(dialog) {
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!inside) dialog.close();
  });
}

function clampPopover(popoverEl, rect) {
  if (!popoverEl) return;
  const pad = 10;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const box = popoverEl.getBoundingClientRect();
  const w = box.width || 220;
  const h = box.height || 200;
  let left = Math.min(Math.max(pad, rect.left), Math.max(pad, vw - w - pad));
  let top = rect.bottom + 4;
  if (top + h + pad > vh) {
    top = Math.max(pad, rect.top - h - 4);
  }
  popoverEl.style.left = `${Math.round(left)}px`;
  popoverEl.style.top = `${Math.round(top)}px`;
}

export function createChatActionsController({
  apiFetch,
  getActiveChatId,
  onConversationsMutated,
  onConversationCleared,
  onConversationDeleted,
  showToast,
}) {
  const anchorEl = document.getElementById('msg-menu-anchor');
  const popoverEl = document.getElementById('chat-context-popover');
  const itemsGroup = document.getElementById('chat-context-items');

  const confirmDialog = document.getElementById('chat-confirm-dialog');
  const confirmTitle = document.getElementById('chat-confirm-title');
  const confirmDesc = document.getElementById('chat-confirm-desc');
  const confirmErrorEl = document.getElementById('chat-confirm-error');
  const confirmOkBtn = document.getElementById('chat-confirm-ok');
  const confirmCancelBtn = document.getElementById('chat-confirm-cancel');
  const confirmCloseBtn = document.getElementById('chat-confirm-close');

  installDialogFallback(confirmDialog);
  const supportsAnchorPos = typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end');

  let pendingConfirmAction = null;
  let confirmInvoker = null;

  if (itemsGroup && !('focusGroup' in HTMLElement.prototype)) {
    itemsGroup.setAttribute('role', 'menu');
    itemsGroup.addEventListener(
      'keydown',
      (event) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
        const items = [...itemsGroup.querySelectorAll('button')].filter((b) => !b.hidden && !b.disabled);
        if (items.length === 0) return;
        const cur = items.indexOf(document.activeElement);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? items.length - 1
              : cur < 0
                ? 0
                : (cur + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        event.preventDefault();
        event.stopImmediatePropagation();
        items[next].focus({ preventScroll: true });
      },
      true,
    );
  }

  function closeMenu() {
    if (popoverEl?.matches?.(':popover-open')) {
      try {
        popoverEl.hidePopover();
      } catch {
        // ignore
      }
    }
  }

  function setConfirmError(msg) {
    if (!confirmErrorEl) {
      if (msg) showToast?.(msg);
      return;
    }
    confirmErrorEl.textContent = msg || '';
    confirmErrorEl.hidden = !msg;
  }

  function openConfirm({ title, desc, okLabel, onConfirm }) {
    if (!confirmDialog) return;
    confirmInvoker = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeMenu();
    setConfirmError('');
    pendingConfirmAction = onConfirm;
    if (confirmTitle) confirmTitle.textContent = title;
    if (confirmDesc) confirmDesc.textContent = desc;
    if (confirmOkBtn) {
      confirmOkBtn.textContent = okLabel;
      confirmOkBtn.disabled = false;
    }
    if (!confirmDialog.open) confirmDialog.showModal();
    confirmCancelBtn?.focus();
  }

  confirmOkBtn?.addEventListener('click', async () => {
    const fn = pendingConfirmAction;
    if (!fn) return;
    setConfirmError('');
    confirmOkBtn.disabled = true;
    try {
      const result = await fn();
      if (result && typeof result === 'object' && result.error) {
        setConfirmError(String(result.error));
        return;
      }
      pendingConfirmAction = null;
      confirmDialog?.close();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || 'Aktion fehlgeschlagen');
      setConfirmError(msg);
    } finally {
      confirmOkBtn.disabled = false;
    }
  });
  confirmCancelBtn?.addEventListener('click', () => confirmDialog?.close());
  confirmCloseBtn?.addEventListener('click', () => confirmDialog?.close());
  confirmDialog?.addEventListener('close', () => {
    pendingConfirmAction = null;
    setConfirmError('');
    const inv = confirmInvoker;
    confirmInvoker = null;
    if (inv && inv.isConnected) inv.focus({ preventScroll: true });
  });

  async function togglePin(conv) {
    closeMenu();
    const nextPinned = !conv.pinned;
    try {
      const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned: nextPinned }),
      });
      if (!res.ok) {
        showToast?.('Anheften fehlgeschlagen');
        return;
      }
      showToast?.(nextPinned ? 'Chat angeheftet' : 'Chat gelöst');
      await onConversationsMutated?.();
    } catch {
      showToast?.('Anheften fehlgeschlagen');
    }
  }

  async function setArchived(conv, nextArchived, { allowUndo = false } = {}) {
    try {
      const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/archive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ archived: nextArchived }),
      });
      if (!res.ok) {
        showToast?.('Archivieren fehlgeschlagen');
        return;
      }
      if (nextArchived && allowUndo) {
        showToast?.('Chat archiviert', {
          actionLabel: 'Rückgängig',
          durationMs: 5000,
          onAction: () => {
            void setArchived(conv, false, { allowUndo: false });
          },
        });
      } else {
        showToast?.(nextArchived ? 'Chat archiviert' : 'Aus Archiv wiederhergestellt');
      }
      await onConversationsMutated?.();
    } catch {
      showToast?.('Archivieren fehlgeschlagen');
    }
  }

  async function toggleArchive(conv) {
    closeMenu();
    await setArchived(conv, !conv.archived, { allowUndo: !conv.archived });
  }

  async function markRead(conv) {
    closeMenu();
    try {
      const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/read`, { method: 'POST' });
      if (res.ok) {
        await onConversationsMutated?.();
      }
    } catch {
      // ignore
    }
  }

  function promptClear(conv) {
    openConfirm({
      title: 'Chatverlauf leeren',
      desc: `Alle Nachrichten in „${conv.displayName || conv.chatId}“ lokal auf diesem Gerät löschen? Der Kontakt/die Gruppe bleibt bestehen.`,
      okLabel: 'Verlauf leeren',
      onConfirm: async () => {
        const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}/clear`, { method: 'POST' });
        if (!res.ok) {
          showToast?.('Leeren fehlgeschlagen');
          return;
        }
        showToast?.('Chatverlauf geleert');
        await onConversationCleared?.(conv.chatId);
      },
    });
  }

  function promptDelete(conv) {
    openConfirm({
      title: 'Chat löschen',
      desc: `Den gesamten Verlauf von „${conv.displayName || conv.chatId}“ lokal löschen und aus der Chatliste entfernen?`,
      okLabel: 'Chat löschen',
      onConfirm: async () => {
        const res = await apiFetch(`/v1/conversations/${encodeURIComponent(conv.chatId)}`, { method: 'DELETE' });
        if (!res.ok) {
          showToast?.('Löschen fehlgeschlagen');
          return;
        }
        showToast?.('Chat gelöscht');
        await onConversationDeleted?.(conv.chatId);
      },
    });
  }

  function openChatMenu(conv, { sourceEl = null, point = null, keyboard = false } = {}) {
    if (!popoverEl || !itemsGroup || !conv) return;
    closeMenu();

    const frag = document.createDocumentFragment();
    const addBtn = (action, label, onClick, { danger = false, checked = null } = {}) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'msg-menu-item' + (danger ? ' is-danger' : '') + (checked ? ' is-checked' : '');
      btn.dataset.chatAction = action;
      if (checked !== null) {
        btn.setAttribute('role', 'menuitemcheckbox');
        btn.setAttribute('aria-checked', String(Boolean(checked)));
      } else if (!('focusGroup' in HTMLElement.prototype)) {
        btn.setAttribute('role', 'menuitem');
      }
      const span = document.createElement('span');
      setEmojifiedText(span, label);
      btn.appendChild(span);
      if (checked !== null) {
        const mark = document.createElement('span');
        mark.className = 'msg-menu-check';
        mark.setAttribute('aria-hidden', 'true');
        mark.textContent = checked ? '✓' : '';
        btn.appendChild(mark);
      }
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        onClick();
      });
      frag.appendChild(btn);
    };

    addBtn('pin', '📌 Anheften', () => void togglePin(conv), { checked: Boolean(conv.pinned) });
    addBtn('archive', '📦 Archivieren', () => void toggleArchive(conv), { checked: Boolean(conv.archived) });
    if (conv.unreadCount > 0) {
      addBtn('read', '✓ Als gelesen markieren', () => void markRead(conv));
    }
    frag.appendChild(document.createElement('hr'));
    addBtn('clear', 'Verlauf leeren…', () => promptClear(conv), { danger: true });
    addBtn('delete', 'Chat löschen…', () => promptDelete(conv), { danger: true });

    itemsGroup.replaceChildren(frag);

    let anchorNode = sourceEl;
    let rect;
    if (point && anchorEl) {
      anchorEl.style.left = `${Math.round(point.x)}px`;
      anchorEl.style.top = `${Math.round(point.y)}px`;
      anchorNode = anchorEl;
      rect = { left: point.x, right: point.x, top: point.y, bottom: point.y };
    } else if (sourceEl) {
      rect = sourceEl.getBoundingClientRect();
    } else {
      rect = { left: 20, right: 20, top: 80, bottom: 80 };
    }

    try {
      if (anchorNode) popoverEl.showPopover({ source: anchorNode });
      else popoverEl.showPopover();
    } catch {
      popoverEl.showPopover();
    }

    if (!supportsAnchorPos) {
      clampPopover(popoverEl, rect);
    }
    if (keyboard) {
      itemsGroup.querySelector('button')?.focus({ preventScroll: true });
    }
  }

  function attachRowMenu(row, conv) {
    if (!popoverEl || !itemsGroup) return;
    // Sibling ⋮ menu button (never nested inside another <button>)
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-row-menu-btn';
    btn.title = 'Chat-Aktionen';
    btn.setAttribute('aria-label', `Aktionen für ${conv.displayName || conv.chatId}`);
    btn.setAttribute('aria-haspopup', 'menu');
    btn.textContent = '⋮';
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openChatMenu(conv, { sourceEl: btn, keyboard: ev.detail === 0 });
    });
    row.appendChild(btn);

    row.addEventListener('contextmenu', (ev) => {
      ev.preventDefault();
      openChatMenu(conv, { point: { x: ev.clientX, y: ev.clientY } });
    });

    // Mobile long-press with synthetic-click suppression on lift
    let lpTimer = null;
    let suppressClickUntil = 0;
    let sx = 0;
    let sy = 0;
    const cancel = () => {
      if (lpTimer !== null) {
        clearTimeout(lpTimer);
        lpTimer = null;
      }
    };
    row.addEventListener(
      'click',
      (ev) => {
        if (Date.now() < suppressClickUntil) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
        }
      },
      true,
    );
    row.addEventListener(
      'pointerdown',
      (ev) => {
        if (ev.pointerType !== 'touch' && ev.pointerType !== 'pen') return;
        if (ev.target?.closest?.('.chat-row-menu-btn')) return;
        sx = ev.clientX;
        sy = ev.clientY;
        lpTimer = setTimeout(() => {
          lpTimer = null;
          suppressClickUntil = Date.now() + 500;
          navigator.vibrate?.(12);
          openChatMenu(conv, { point: { x: sx, y: sy } });
        }, 480);
      },
      { passive: true },
    );
    row.addEventListener(
      'pointermove',
      (ev) => {
        if (lpTimer !== null && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 10) cancel();
      },
      { passive: true },
    );
    row.addEventListener('pointerup', cancel, { passive: true });
    row.addEventListener('pointercancel', cancel, { passive: true });
  }

  return {
    openChatMenu,
    openConfirm,
    attachRowMenu,
    closeMenu,
    togglePin,
    toggleArchive,
  };
}

export function createTypingController({ apiFetch, getActiveChatId }) {
  let activeTypingChat = null;
  let lastSentAt = 0;
  let idleTimer = null;

  function sendState(chatId, isTyping) {
    if (!chatId) return;
    void apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/typing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ isTyping }),
    }).catch(() => undefined);
  }

  function stop() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (activeTypingChat) {
      const prev = activeTypingChat;
      activeTypingChat = null;
      lastSentAt = 0;
      sendState(prev, false);
    }
  }

  function notifyInput(hasText) {
    const chatId = getActiveChatId();
    if (!chatId || !hasText) {
      stop();
      return;
    }
    if (activeTypingChat && activeTypingChat !== chatId) {
      stop();
    }
    const now = Date.now();
    if (activeTypingChat !== chatId || now - lastSentAt >= 2500) {
      activeTypingChat = chatId;
      lastSentAt = now;
      sendState(chatId, true);
    }
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => stop(), 4000);
  }

  return { notifyInput, stop };
}

export function createFullTextSearchController({
  apiFetch,
  resultsEl,
  onSelectHit,
}) {
  let debounceTimer = null;
  let abortCtrl = null;
  let searchGen = 0;

  function clear() {
    clearTimeout(debounceTimer);
    debounceTimer = null;
    abortCtrl?.abort();
    abortCtrl = null;
    searchGen++;
    if (resultsEl) {
      resultsEl.hidden = true;
      resultsEl.replaceChildren();
    }
  }

  function renderResults(query, hits) {
    if (!resultsEl) return;
    if (!query || query.length < 2) {
      resultsEl.hidden = true;
      resultsEl.replaceChildren();
      return;
    }
    const frag = document.createDocumentFragment();
    const header = document.createElement('div');
    header.className = 'search-section-header';
    header.textContent = hits.length > 0 ? `Nachrichten (${hits.length})` : 'Keine Nachrichten gefunden';
    frag.appendChild(header);

    for (const hit of hits) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'search-hit-row';
      btn.dataset.chatId = hit.chatId;
      btn.dataset.messageId = hit.messageId;

      const top = document.createElement('div');
      top.className = 'search-hit-top';
      const chatName = document.createElement('span');
      chatName.className = 'search-hit-chat';
      setEmojifiedText(chatName, hit.chatName || hit.chatId);
      const time = document.createElement('span');
      time.className = 'search-hit-time';
      if (hit.createdAt) {
        const d = new Date(hit.createdAt);
        if (!Number.isNaN(d.getTime())) {
          time.textContent = d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: '2-digit' });
        }
      }
      top.append(chatName, time);

      const snippet = document.createElement('div');
      snippet.className = 'search-hit-snippet';
      setEmojifiedText(snippet, hit.text || '');

      btn.append(top, snippet);
      btn.addEventListener('click', () => {
        void onSelectHit(hit.chatId, hit.messageId);
      });
      frag.appendChild(btn);
    }

    resultsEl.replaceChildren(frag);
    resultsEl.hidden = false;
  }

  function schedule(query) {
    const q = String(query || '').trim();
    clearTimeout(debounceTimer);
    abortCtrl?.abort();
    if (q.length < 2) {
      if (resultsEl) {
        resultsEl.hidden = true;
        resultsEl.replaceChildren();
      }
      return;
    }
    const gen = ++searchGen;
    debounceTimer = setTimeout(async () => {
      abortCtrl = new AbortController();
      try {
        const res = await apiFetch(`/v1/search?q=${encodeURIComponent(q)}&limit=30`, {
          signal: abortCtrl.signal,
        });
        if (gen !== searchGen || !res.ok) return;
        const data = await res.json();
        if (gen !== searchGen) return;
        renderResults(q, Array.isArray(data.messages) ? data.messages : []);
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }, 200);
  }

  return { schedule, clear };
}

export function isDesktopAppHost(win = typeof window !== 'undefined' ? window : undefined) {
  if (!win) return false;
  // Explicit read-only marker injected by dreimal-desktop (zero Tauri IPC),
  // plus WebView2 fallback (`window.chrome.webview`) for already-installed builds.
  return Boolean(win.__THREEMA_DESKTOP__ || win.chrome?.webview);
}

export function createBrowserNotificationsController({ onOpenChat, showToast }) {
  const section = document.getElementById('settings-web-notif-section');
  const segmented = document.getElementById('web-notif-segmented');
  const statusHint = document.getElementById('web-notif-hint');
  const desktopHost = isDesktopAppHost();
  const supported = !desktopHost && typeof window !== 'undefined' && 'Notification' in window;

  let enabled = false;
  if (supported) {
    try {
      enabled = localStorage.getItem(NOTIF_PREF_KEY) === 'on' && Notification.permission === 'granted';
    } catch {
      enabled = false;
    }
  }

  function render() {
    if (section) {
      section.hidden = desktopHost;
    }
    if (desktopHost || !segmented) return;
    const val = enabled ? 'on' : 'off';
    for (const btn of segmented.querySelectorAll('.seg-btn')) {
      btn.setAttribute('aria-checked', String(btn.dataset.webNotif === val));
      btn.disabled = !supported;
    }
    if (statusHint) {
      if (!supported) {
        statusHint.textContent = 'Browser unterstützt keine Web-Benachrichtigungen';
      } else if (Notification.permission === 'denied') {
        statusHint.textContent = 'Im Browser blockiert (in Website-Einstellungen erlauben)';
      } else if (enabled) {
        statusHint.textContent = 'Aktiv bei minimiertem/inaktivem Tab';
      } else {
        statusHint.textContent = 'Desktop-/PWA-Meldung bei neuen Nachrichten';
      }
    }
  }

  async function setEnabled(next) {
    if (desktopHost || !supported) return;
    if (next) {
      if (Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          enabled = false;
          render();
          showToast?.('Benachrichtigungen nicht erlaubt');
          return;
        }
      } else if (Notification.permission !== 'granted') {
        enabled = false;
        render();
        showToast?.('Benachrichtigungen sind im Browser blockiert');
        return;
      }
      enabled = true;
      try {
        localStorage.setItem(NOTIF_PREF_KEY, 'on');
      } catch {
        // ignore
      }
    } else {
      enabled = false;
      try {
        localStorage.setItem(NOTIF_PREF_KEY, 'off');
      } catch {
        // ignore
      }
    }
    render();
  }

  segmented?.addEventListener('click', (ev) => {
    const btn = ev.target?.closest?.('.seg-btn');
    if (!btn || btn.disabled) return;
    void setEnabled(btn.dataset.webNotif === 'on');
  });

  function notifyIncoming({ chatId, chatName, preview }) {
    if (desktopHost || !enabled || !supported || Notification.permission !== 'granted') return;
    if (document.visibilityState === 'visible') return;
    try {
      const n = new Notification(chatName || 'Threema', {
        body: preview || 'Neue Nachricht',
        tag: `threema:${chatId}`,
        icon: '/icon-192.png',
      });
      n.addEventListener('click', () => {
        window.focus();
        n.close();
        if (chatId) void onOpenChat?.(chatId);
      });
    } catch {
      // ignore
    }
  }

  render();
  return { notifyIncoming, render, isEnabled: () => enabled };
}
