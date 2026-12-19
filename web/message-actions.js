// Deep UI module for Threema 2.0 message actions:
// Hover/focus quick-action bar, context/long-press popover menu, emoji reactions + full picker,
// quote/reply bar, inline edit mode, delete (everyone / local) dialog, forward dialog,
// copy-to-clipboard toast, and message-info dialog (timestamps, reaction senders, edit history).
//
// Zero innerHTML — strict CSP + Trusted Types compliant.
// Uses native web APIs: popover="auto", focusgroup="menu nomemory" (+ JS fallback),
// CSS Anchor Positioning gated behind @supports (+ viewport-clamped fallback),
// <dialog closedby="any"> (+ backdrop click fallback).

import { EMOJI_SHORTCODES } from './emojis.js';
import { setEmojifiedText } from './emoji-render.js';
import { formatFilePreviewLabel } from './message-preview.js?v=1';

export const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

const CURATED_PICKER_GROUPS = [
  {
    id: 'recent',
    label: 'Beliebt',
    emojis: ['👍', '👎', '❤️', '😂', '😮', '😢', '🙏', '🔥', '🎉', '👏', '👌', '🤝', '🤔', '😅', '😎', '🥳', '💯', '✅', '❌', '👀', '🚀', '🍻', '☕', '🫡'],
  },
  {
    id: 'smileys',
    label: 'Smileys',
    emojis: ['😀', '😃', '😄', '😁', '😆', '😅', '🤣', '😂', '🙂', '😉', '😊', '😇', '🥰', '😍', '🤩', '😘', '😋', '😜', '🤪', '🤨', '🧐', '🤓', '😎', '🥳', '😏', '😒', '😞', '😔', '😟', '😕', '🙁', '😣', '😖', '😫', '😩', '🥺', '😢', '😭', '😤', '😠', '😡', '🤬', '🤯', '😳', '🥵', '🥶', '😱', '😨', '😰', '😥', '😓', '🤗', '🤔', '🤭', '🤫', '🤥', '😶', '😐', '😑', '😬', '🙄', '😯', '😦', '😧', '😮', '😲', '🥱', '😴', '🤤', '😪', '😵', '🤐', '🥴', '🤢', '🤮', '🤧', '😷', '🤒', '🤕'],
  },
  {
    id: 'gestures',
    label: 'Gesten',
    emojis: ['👋', '🤚', '🖐️', '✋', '🖖', '👌', '🤌', '🤏', '✌️', '🤞', '🤟', '🤘', '🤙', '👈', '👉', '👆', '👇', '☝️', '👍', '👎', '✊', '👊', '🤛', '🤜', '👏', '🙌', '👐', '🤲', '🤝', '🙏', '💪', '🫡', '🫶'],
  },
  {
    id: 'symbols',
    label: 'Symbole & Objekte',
    emojis: ['❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '💔', '❤️‍🔥', '💯', '✨', '⭐', '🌟', '⚡', '🔥', '💥', '🎉', '🎊', '🎈', '🎁', '🏆', '🥇', '🎯', '✅', '❌', '⚠️', '❓', '❗', '💡', '📌', '📎', '🔒', '🔑', '🛠️', '⚙️', '💻', '📱', '📷', '🎵', '🎧', '🍕', '🍔', '🍺', '🍻', '🍷', '☕', '🚀', '🏠', '🚗'],
  },
];

const RECENT_REACTIONS_KEY = 'threema.recentReactions.v1';

/**
 * Capability predicate for message actions.
 */
export function computeMessageCapabilities(msg, { readOnly = false } = {}) {
  const isLocalOutbox = Boolean(msg?._localOutbox);
  const isRegular = msg?.kind === 'regular';
  const isOutbound = msg?.direction === 'outbound';
  const isPoll = Boolean(msg?.poll);
  const hasText = typeof msg?.text === 'string' && msg.text.trim().length > 0;
  const hasFile = Boolean(msg?.file);

  return {
    canReact: isRegular && !isLocalOutbox,
    canReply: isRegular && !isLocalOutbox && !readOnly,
    canEdit: isRegular && isOutbound && !isLocalOutbox && !readOnly && hasText && !isPoll,
    canDeleteEveryone: isRegular && isOutbound && !isLocalOutbox,
    canDeleteLocal: !isLocalOutbox,
    canForward: isRegular && !isLocalOutbox && !isPoll,
    canCopy: hasText,
    canShare: isRegular && !isLocalOutbox && (hasText || hasFile),
    canStar: isRegular && !isLocalOutbox,
    canShowInfo: isRegular && !isLocalOutbox,
  };
}

function loadRecentReactions() {
  try {
    const raw = localStorage.getItem(RECENT_REACTIONS_KEY);
    if (!raw) return [...QUICK_REACTIONS];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return [...QUICK_REACTIONS];
    const merged = [...parsed.filter((e) => typeof e === 'string' && e.length > 0)];
    for (const q of QUICK_REACTIONS) {
      if (!merged.includes(q)) merged.push(q);
    }
    return merged.slice(0, 6);
  } catch {
    return [...QUICK_REACTIONS];
  }
}

function recordRecentReaction(emoji) {
  try {
    const current = loadRecentReactions().filter((e) => e !== emoji);
    current.unshift(emoji);
    localStorage.setItem(RECENT_REACTIONS_KEY, JSON.stringify(current.slice(0, 12)));
  } catch {
    // ignore storage quota errors
  }
}

const filePreviewLabel = formatFilePreviewLabel;

function formatFullDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('de-DE', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function makeIcon(paths, size = 16, { fill = 'none' } = {}) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', fill);
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function installDialogLightDismissFallback(dialog) {
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside =
      rect.top <= event.clientY &&
      event.clientY <= rect.top + rect.height &&
      rect.left <= event.clientX &&
      event.clientX <= rect.left + rect.width;
    if (!inside) {
      dialog.close();
    }
  });
}

function installFocusgroupMenuFallback(menuGroup) {
  if (!menuGroup || 'focusGroup' in HTMLElement.prototype) return;
  menuGroup.setAttribute('role', 'menu');
  const syncRoles = () => {
    menuGroup.querySelectorAll('button:not([role])').forEach((btn) => {
      btn.setAttribute('role', 'menuitem');
    });
  };
  syncRoles();
  menuGroup.addEventListener(
    'keydown',
    (event) => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      const items = [...menuGroup.querySelectorAll('button')].filter(
        (b) => !b.hidden && !b.disabled && b.getAttribute('aria-disabled') !== 'true',
      );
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
  return syncRoles;
}

function clampPopoverToViewport(popoverEl, anchorRect) {
  if (!popoverEl) return;
  const pad = 10;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // Temporarily allow natural measurement
  const rect = popoverEl.getBoundingClientRect();
  const w = rect.width || 240;
  const h = rect.height || 260;

  let left = anchorRect.left;
  if (left + w + pad > vw) {
    left = Math.max(pad, anchorRect.right - w);
  }
  if (left < pad) left = pad;
  if (left + w + pad > vw) left = Math.max(pad, vw - w - pad);

  let top = anchorRect.bottom + 6;
  if (top + h + pad > vh) {
    const above = anchorRect.top - h - 6;
    top = above >= pad ? above : Math.max(pad, vh - h - pad);
  }

  popoverEl.style.left = `${Math.round(left)}px`;
  popoverEl.style.top = `${Math.round(top)}px`;
}

export function createMessageActionsController({
  apiFetch,
  getActiveChatId,
  getConversations,
  isActiveChatReadOnly,
  isMessageStarred,
  onStarChanged,
  composerInput,
  updateSendButtonState,
  onMessagesMutated,
  onLocalMessageRemoved,
  onJumpToMessage,
}) {
  // Authoritative state for composer mode
  const composerAction = {
    mode: 'idle', // 'idle' | 'replying' | 'editing'
    chatId: null,
    message: null,
    savedDraft: null,
  };

  let menuTarget = null; // { chatId, msg, triggerEl, rowEl }
  let pickerTarget = null; // { chatId, msg, onSelectEmoji, triggerEl }
  let pendingDelete = null; // { chatId, msg }
  let deleteInvoker = null;
  let forwardInvoker = null;
  let infoInvoker = null;
  let pendingForward = null; // { chatId, msg, selectedChatIds: Set<string> }
  let toastTimer = null;
  let activeMenuRow = null;
  let pendingGestureReopen = null; // guards against popover="auto" light-dismiss on long-press pointerup
  let activeLongPressCancel = null;

  // ---------- DOM elements created lazily / bound to index.html ----------
  const actionBar = document.getElementById('composer-action-bar');
  const actionBarTitle = document.getElementById('composer-action-title');
  const actionBarPreview = document.getElementById('composer-action-preview');
  const actionBarCancel = document.getElementById('composer-action-cancel');

  const anchorEl = document.getElementById('msg-menu-anchor');
  const menuPopover = document.getElementById('msg-context-popover');
  const menuQuickRow = document.getElementById('msg-context-reactions');
  const menuItemsGroup = document.getElementById('msg-context-items');

  const reactionPickerPopover = document.getElementById('emoji-picker-popover');
  const reactionPickerSearch = document.getElementById('emoji-picker-search');
  const reactionPickerTabs = document.getElementById('emoji-picker-tabs');
  const reactionPickerGrid = document.getElementById('emoji-picker-grid');

  const deleteDialog = document.getElementById('msg-delete-dialog');
  const deleteDialogDesc = document.getElementById('msg-delete-desc');
  const deleteErrorEl = document.getElementById('msg-delete-error');
  const deleteEveryoneBtn = document.getElementById('msg-delete-everyone-btn');
  const deleteLocalBtn = document.getElementById('msg-delete-local-btn');
  const deleteCancelBtn = document.getElementById('msg-delete-cancel-btn');
  const deleteCloseBtn = document.getElementById('msg-delete-close');

  const forwardDialog = document.getElementById('msg-forward-dialog');
  const forwardSearch = document.getElementById('msg-forward-search');
  const forwardList = document.getElementById('msg-forward-list');
  const forwardErrorEl = document.getElementById('msg-forward-error');
  const forwardSubmitBtn = document.getElementById('msg-forward-submit');
  const forwardCloseBtn = document.getElementById('msg-forward-close');
  const forwardCancelBtn = document.getElementById('msg-forward-cancel');

  const infoDialog = document.getElementById('msg-info-dialog');
  const infoBody = document.getElementById('msg-info-body');
  const infoCloseBtn = document.getElementById('msg-info-close');

  const toastEl = document.getElementById('app-toast');
  const toastTextEl = document.getElementById('app-toast-text');
  const toastActionBtn = document.getElementById('app-toast-action');
  let toastHideTimer = null;
  let toastActionHandler = null;
  let toastDurationMs = 2200;
  let toastPaused = false;

  installDialogLightDismissFallback(deleteDialog);
  installDialogLightDismissFallback(forwardDialog);
  installDialogLightDismissFallback(infoDialog);
  const syncMenuRoles = installFocusgroupMenuFallback(menuItemsGroup);

  const supportsAnchorPos = typeof CSS !== 'undefined' && CSS.supports?.('position-area: block-end');
  const isMobileSheetViewport = () => window.matchMedia?.('(max-width: 720px)').matches === true;

  function setMenuRowHighlight(rowEl) {
    if (activeMenuRow && activeMenuRow !== rowEl) {
      activeMenuRow.classList.remove('is-menu-open');
    }
    activeMenuRow = rowEl || null;
    if (activeMenuRow) {
      activeMenuRow.classList.add('is-menu-open');
    }
  }

  menuPopover?.addEventListener('toggle', (ev) => {
    if (ev.newState === 'closed') {
      if (pendingGestureReopen && Date.now() < pendingGestureReopen.expiresAt) {
        const reopen = pendingGestureReopen;
        pendingGestureReopen = null;
        queueMicrotask(() => {
          try {
            if (!isMobileSheetViewport() && reopen.anchorNode) {
              menuPopover.showPopover({ source: reopen.anchorNode });
            } else {
              menuPopover.showPopover();
            }
          } catch {
            try {
              menuPopover.showPopover();
            } catch {
              // ignore
            }
          }
          if (!isMobileSheetViewport() && !supportsAnchorPos && reopen.anchorRect) {
            clampPopoverToViewport(menuPopover, reopen.anchorRect);
          }
          setMenuRowHighlight(reopen.rowEl);
        });
        return;
      }
      setMenuRowHighlight(null);
      menuTarget = null;
    }
  });

  // Cancel any active touch long-press if the messages container scrolls
  document.getElementById('messages-scroll')?.addEventListener(
    'scroll',
    () => {
      activeLongPressCancel?.();
    },
    { passive: true },
  );

  function dismissToast() {
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    toastTimer = null;
    toastActionHandler = null;
    if (!toastEl) return;
    toastEl.classList.remove('is-visible');
    toastHideTimer = setTimeout(() => {
      if (!toastEl.classList.contains('is-visible')) {
        toastEl.hidden = true;
        toastEl.classList.remove('has-action');
        if (toastActionBtn) toastActionBtn.hidden = true;
      }
    }, 180);
  }

  function scheduleToastDismiss(delayMs) {
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (toastPaused || (toastEl && toastEl.contains(document.activeElement))) {
        return;
      }
      dismissToast();
    }, delayMs);
  }

  toastActionBtn?.addEventListener('click', () => {
    const fn = toastActionHandler;
    dismissToast();
    if (typeof fn === 'function') {
      void fn();
    }
  });

  if (toastEl) {
    const pauseToast = () => {
      if (!toastEl.classList.contains('has-action')) return;
      toastPaused = true;
      clearTimeout(toastTimer);
    };
    const resumeToast = () => {
      if (!toastPaused) return;
      toastPaused = false;
      if (toastEl.classList.contains('is-visible') && !toastEl.contains(document.activeElement)) {
        scheduleToastDismiss(Math.min(toastDurationMs, 2400));
      }
    };
    toastEl.addEventListener('pointerenter', pauseToast);
    toastEl.addEventListener('pointerleave', resumeToast);
    toastEl.addEventListener('focusin', pauseToast);
    toastEl.addEventListener('focusout', () => {
      queueMicrotask(resumeToast);
    });
  }

  function showToast(message, opts = null) {
    if (!toastEl || !message) return;
    clearTimeout(toastTimer);
    clearTimeout(toastHideTimer);
    toastPaused = false;

    const actionLabel = opts && typeof opts.actionLabel === 'string' && opts.actionLabel.trim() ? opts.actionLabel.trim() : '';
    const onAction = opts && typeof opts.onAction === 'function' ? opts.onAction : null;
    const hasAction = Boolean(actionLabel && onAction && toastActionBtn);

    if (toastTextEl) {
      toastTextEl.textContent = message;
    } else {
      toastEl.textContent = message;
    }

    toastActionHandler = hasAction ? onAction : null;
    if (toastActionBtn) {
      toastActionBtn.hidden = !hasAction;
      toastActionBtn.textContent = hasAction ? actionLabel : '';
    }
    toastEl.classList.toggle('has-action', hasAction);
    toastEl.hidden = false;
    toastEl.classList.add('is-visible');

    toastDurationMs = Number(opts?.durationMs) > 0 ? Number(opts.durationMs) : hasAction ? 5000 : 2200;
    scheduleToastDismiss(toastDurationMs);
  }

  function closePopovers() {
    pendingGestureReopen = null;
    if (menuPopover?.matches?.(':popover-open')) {
      try {
        menuPopover.hidePopover();
      } catch {
        // ignore
      }
    }
    if (reactionPickerPopover?.matches?.(':popover-open')) {
      try {
        reactionPickerPopover.hidePopover();
      } catch {
        // ignore
      }
    }
    setMenuRowHighlight(null);
    menuTarget = null;
    pickerTarget = null;
  }

  function renderComposerActionBar() {
    if (!actionBar) return;
    if (composerAction.mode === 'idle' || !composerAction.message) {
      actionBar.hidden = true;
      actionBar.dataset.mode = 'idle';
      if (actionBarTitle) actionBarTitle.textContent = '';
      if (actionBarPreview) actionBarPreview.textContent = '';
      return;
    }
    const msg = composerAction.message;
    actionBar.hidden = false;
    actionBar.dataset.mode = composerAction.mode;
    if (composerAction.mode === 'editing') {
      if (actionBarTitle) actionBarTitle.textContent = 'Nachricht bearbeiten';
      if (actionBarPreview) setEmojifiedText(actionBarPreview, (msg.text || '').slice(0, 140));
    } else {
      const who = msg.direction === 'outbound' ? 'Du' : msg.sender?.name || 'Antwort';
      if (actionBarTitle) setEmojifiedText(actionBarTitle, `Antwort an ${who}`);
      const previewText = msg.text ? msg.text.slice(0, 140) : filePreviewLabel(msg.file);
      if (actionBarPreview) setEmojifiedText(actionBarPreview, previewText || 'Nachricht');
    }
  }

  function cancelComposerAction({ restoreDraft = true } = {}) {
    if (composerAction.mode === 'idle') return false;
    const wasEditing = composerAction.mode === 'editing';
    const prevDraft = composerAction.savedDraft;
    composerAction.mode = 'idle';
    composerAction.chatId = null;
    composerAction.message = null;
    composerAction.savedDraft = null;
    if (wasEditing && restoreDraft && composerInput) {
      composerInput.value = prevDraft ?? '';
      updateSendButtonState?.();
    }
    renderComposerActionBar();
    return true;
  }

  function resetForChatChange() {
    closePopovers();
    cancelComposerAction({ restoreDraft: false });
    if (deleteDialog?.open) deleteDialog.close();
    if (forwardDialog?.open) forwardDialog.close();
    if (infoDialog?.open) infoDialog.close();
  }

  function startReply(chatId, msg) {
    const caps = computeMessageCapabilities(msg, { readOnly: Boolean(isActiveChatReadOnly?.()) });
    if (!caps.canReply || getActiveChatId() !== chatId) return;
    if (composerAction.mode === 'editing') {
      cancelComposerAction({ restoreDraft: true });
    }
    closePopovers();
    composerAction.mode = 'replying';
    composerAction.chatId = chatId;
    composerAction.message = msg;
    composerAction.savedDraft = null;
    renderComposerActionBar();
    composerInput?.focus();
    updateSendButtonState?.();
  }

  function startEdit(chatId, msg) {
    const caps = computeMessageCapabilities(msg, { readOnly: Boolean(isActiveChatReadOnly?.()) });
    if (!caps.canEdit || getActiveChatId() !== chatId) return;
    closePopovers();
    if (composerAction.mode !== 'editing') {
      composerAction.savedDraft = composerInput ? composerInput.value : '';
    }
    composerAction.mode = 'editing';
    composerAction.chatId = chatId;
    composerAction.message = msg;
    renderComposerActionBar();
    if (composerInput) {
      composerInput.value = msg.text || '';
      composerInput.focus();
      composerInput.setSelectionRange(composerInput.value.length, composerInput.value.length);
    }
    updateSendButtonState?.();
  }

  async function toggleReaction(chatId, msg, emoji) {
    if (!chatId || !msg || !emoji) return;
    closePopovers();
    recordRecentReaction(emoji);
    try {
      const res = await apiFetch(
        `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/reactions`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ emoji, action: 'toggle' }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err?.error?.message || 'Reaktion fehlgeschlagen');
        return;
      }
      await onMessagesMutated?.(chatId, { stickBottom: false });
    } catch (err) {
      if (err instanceof Error && err.message === 'Unauthorized') return;
      showToast('Reaktion konnte nicht gesendet werden');
    }
  }

  async function submitEdit(newText) {
    if (composerAction.mode !== 'editing' || !composerAction.chatId || !composerAction.message) {
      return false;
    }
    const chatId = composerAction.chatId;
    const msg = composerAction.message;
    const trimmed = String(newText ?? '').trim();
    if (!trimmed) {
      showToast('Nachricht darf nicht leer sein');
      return true;
    }
    if (trimmed === (msg.text || '').trim()) {
      cancelComposerAction({ restoreDraft: true });
      return true;
    }
    try {
      const res = await apiFetch(
        `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}`,
        {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: trimmed }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err?.error?.message || `Bearbeiten fehlgeschlagen (${res.status})`);
        return true;
      }
      cancelComposerAction({ restoreDraft: true });
      showToast('Nachricht bearbeitet');
      await onMessagesMutated?.(chatId, { stickBottom: false });
      return true;
    } catch (err) {
      if (err instanceof Error && err.message === 'Unauthorized') return true;
      showToast('Bearbeiten fehlgeschlagen');
      return true;
    }
  }

  function consumeQuoteMessageId(chatId) {
    if (composerAction.mode !== 'replying' || composerAction.chatId !== chatId || !composerAction.message) {
      return undefined;
    }
    const id = String(composerAction.message.id);
    cancelComposerAction({ restoreDraft: false });
    return id;
  }

  async function copyMessageText(msg) {
    const text = msg?.text || '';
    if (!text) return;
    closePopovers();
    try {
      await navigator.clipboard.writeText(text);
      showToast('Text kopiert');
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showToast('Text kopiert');
      } catch {
        showToast('Kopieren fehlgeschlagen');
      }
    }
  }

  async function shareMessage(chatId, msg) {
    if (!msg || typeof navigator === 'undefined' || typeof navigator.share !== 'function') return;
    closePopovers();
    const text = typeof msg.text === 'string' && msg.text.trim() ? msg.text : '';
    try {
      if (msg.file) {
        const mediaUrl = `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/media`;
        const res = await apiFetch(mediaUrl);
        if (res.ok) {
          const blob = await res.blob();
          const mimeType = msg.file.mediaType || blob.type || 'application/octet-stream';
          const fallbackExt = mimeType.includes('/') ? mimeType.split('/')[1].split(';')[0] : 'bin';
          const fileName = msg.file.name || `threema-${msg.id}.${fallbackExt}`;
          const file = new File([blob], fileName, { type: mimeType });
          const shareData = { files: [file], ...(text ? { text } : {}) };
          if (typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
            await navigator.share(shareData);
            return;
          }
        }
        if (text) {
          await navigator.share({ text });
          return;
        }
        showToast('Datei-Teilen wird von diesem Browser nicht unterstützt');
        return;
      }
      if (text) {
        await navigator.share({ text });
      }
    } catch (err) {
      if (err && (err.name === 'AbortError' || err.message === 'Unauthorized')) return;
      showToast('Teilen fehlgeschlagen');
    }
  }

  async function toggleStar(chatId, msg) {
    if (!chatId || !msg) return;
    closePopovers();
    const nextStarred = !Boolean(isMessageStarred?.(chatId, String(msg.id)));
    const senderName = msg.direction === 'outbound' ? 'Du' : msg.sender?.name || msg.sender?.identity || 'Kontakt';
    const textPreview = msg.text ? msg.text.slice(0, 240) : msg.file ? filePreviewLabel(msg.file) : 'Nachricht';
    const messageCreatedAt = msg.status?.createdAt || '';
    try {
      const res = await apiFetch(
        `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/star`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            starred: nextStarred,
            senderName,
            textPreview,
            messageCreatedAt,
          }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err?.error?.message || 'Markieren fehlgeschlagen');
        return;
      }
      const data = await res.json();
      onStarChanged?.(chatId, String(msg.id), Boolean(data.starred), data.record || null);
      if (data.starred) {
        showToast('Nachricht markiert');
      } else {
        showToast('Markierung entfernt', {
          actionLabel: 'Rückgängig',
          durationMs: 5000,
          onAction: () => void toggleStar(chatId, msg),
        });
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'Unauthorized') return;
      showToast('Markieren fehlgeschlagen');
    }
  }

  // ---------- Delete dialog ----------
  function setDeleteError(msg) {
    if (!deleteErrorEl) {
      if (msg) showToast(msg);
      return;
    }
    deleteErrorEl.textContent = msg || '';
    deleteErrorEl.hidden = !msg;
  }

  function setForwardError(msg) {
    if (!forwardErrorEl) {
      if (msg) showToast(msg);
      return;
    }
    forwardErrorEl.textContent = msg || '';
    forwardErrorEl.hidden = !msg;
  }

  function openDeleteDialog(chatId, msg) {
    if (!deleteDialog) return;
    deleteInvoker = menuTarget?.triggerEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    closePopovers();
    setDeleteError('');
    const caps = computeMessageCapabilities(msg, { readOnly: Boolean(isActiveChatReadOnly?.()) });
    pendingDelete = { chatId, msg };
    if (deleteEveryoneBtn) {
      deleteEveryoneBtn.hidden = !caps.canDeleteEveryone;
      deleteEveryoneBtn.disabled = false;
    }
    if (deleteLocalBtn) {
      deleteLocalBtn.disabled = false;
    }
    if (deleteDialogDesc) {
      deleteDialogDesc.textContent = caps.canDeleteEveryone
        ? 'Du kannst diese eigene Nachricht für alle Teilnehmer zurückziehen oder nur aus deiner lokalen Ansicht entfernen.'
        : 'Diese Nachricht wird nur aus deiner lokalen Chat-Ansicht entfernt.';
    }
    if (!deleteDialog.open) {
      deleteDialog.showModal();
    }
    deleteCancelBtn?.focus();
  }

  async function executeDelete(scope) {
    if (!pendingDelete) return;
    const { chatId, msg } = pendingDelete;
    setDeleteError('');
    if (deleteEveryoneBtn) deleteEveryoneBtn.disabled = true;
    if (deleteLocalBtn) deleteLocalBtn.disabled = true;
    try {
      const res = await apiFetch(
        `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}?scope=${encodeURIComponent(scope)}`,
        { method: 'DELETE' },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setDeleteError(err?.error?.message || `Löschen fehlgeschlagen (${res.status}) — bitte erneut versuchen.`);
        return;
      }
      if (composerAction.message && String(composerAction.message.id) === String(msg.id)) {
        cancelComposerAction({ restoreDraft: true });
      }
      if (deleteDialog?.open) deleteDialog.close();
      pendingDelete = null;
      if (scope === 'local') {
        onLocalMessageRemoved?.(chatId, String(msg.id));
        showToast('Lokal gelöscht');
      } else {
        showToast('Für alle gelöscht');
      }
      await onMessagesMutated?.(chatId, { stickBottom: false });
    } catch (err) {
      if (err instanceof Error && err.message === 'Unauthorized') return;
      setDeleteError('Löschen fehlgeschlagen — Verbindung zum Server prüfen und erneut versuchen.');
    } finally {
      if (deleteEveryoneBtn) deleteEveryoneBtn.disabled = false;
      if (deleteLocalBtn) deleteLocalBtn.disabled = false;
    }
  }

  // ---------- Forward dialog ----------
  function renderForwardList() {
    if (!forwardList || !pendingForward) return;
    const focusedChatId =
      document.activeElement instanceof HTMLElement && forwardList.contains(document.activeElement)
        ? document.activeElement.dataset.chatId || null
        : null;
    const q = (forwardSearch?.value || '').trim().toLowerCase();
    const convs = (getConversations?.() || []).filter((c) => !c.isLeft && !c.isDisabled);
    const filtered = q
      ? convs.filter(
          (c) =>
            (c.displayName || '').toLowerCase().includes(q) ||
            (c.identity || '').toLowerCase().includes(q),
        )
      : convs;

    const frag = document.createDocumentFragment();
    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'forward-empty';
      empty.textContent = 'Keine passenden Chats gefunden.';
      frag.appendChild(empty);
    } else {
      for (const conv of filtered) {
        const selected = pendingForward.selectedChatIds.has(conv.chatId);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'forward-row' + (selected ? ' is-selected' : '');
        btn.setAttribute('aria-pressed', String(selected));
        btn.dataset.chatId = conv.chatId;

        const check = document.createElement('span');
        check.className = 'forward-check';
        check.setAttribute('aria-hidden', 'true');
        check.textContent = selected ? '✓' : '';

        const nameWrap = document.createElement('span');
        nameWrap.className = 'forward-name-wrap';
        const name = document.createElement('span');
        name.className = 'forward-name';
        setEmojifiedText(name, conv.displayName || conv.chatId);
        nameWrap.appendChild(name);
        if (conv.type === 'group') {
          const badge = document.createElement('span');
          badge.className = 'forward-sub';
          badge.textContent = 'Gruppe';
          nameWrap.appendChild(badge);
        } else if (conv.identity) {
          const sub = document.createElement('span');
          sub.className = 'forward-sub';
          sub.textContent = conv.identity;
          nameWrap.appendChild(sub);
        }

        btn.append(check, nameWrap);
        btn.addEventListener('click', () => {
          if (pendingForward.selectedChatIds.has(conv.chatId)) {
            pendingForward.selectedChatIds.delete(conv.chatId);
            setForwardError('');
          } else if (pendingForward.selectedChatIds.size < 25) {
            pendingForward.selectedChatIds.add(conv.chatId);
            setForwardError('');
          } else {
            setForwardError('Maximal 25 Empfänger gleichzeitig auswählbar — erst einen abwählen.');
          }
          renderForwardList();
        });
        frag.appendChild(btn);
      }
    }
    forwardList.replaceChildren(frag);
    if (focusedChatId) {
      const nextFocus = forwardList.querySelector(`[data-chat-id="${CSS.escape(focusedChatId)}"]`);
      if (nextFocus instanceof HTMLElement) nextFocus.focus({ preventScroll: true });
    }
    if (forwardSubmitBtn) {
      const count = pendingForward.selectedChatIds.size;
      forwardSubmitBtn.disabled = count === 0;
      forwardSubmitBtn.textContent = count > 0 ? `Weiterleiten (${count})` : 'Weiterleiten';
    }
  }

  function openForwardDialog(chatId, msg) {
    if (!forwardDialog) return;
    forwardInvoker = menuTarget?.triggerEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    closePopovers();
    setForwardError('');
    pendingForward = { chatId, msg, selectedChatIds: new Set() };
    if (forwardSearch) forwardSearch.value = '';
    renderForwardList();
    if (!forwardDialog.open) {
      forwardDialog.showModal();
    }
    forwardSearch?.focus();
  }

  async function executeForward() {
    if (!pendingForward || pendingForward.selectedChatIds.size === 0) return;
    const { chatId, msg, selectedChatIds } = pendingForward;
    const targets = Array.from(selectedChatIds);
    setForwardError('');
    if (forwardSubmitBtn) forwardSubmitBtn.disabled = true;
    try {
      const res = await apiFetch(
        `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/forward`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ targetChatIds: targets }),
        },
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setForwardError(err?.error?.message || `Weiterleiten fehlgeschlagen (${res.status}) — bitte erneut versuchen.`);
        return;
      }
      if (forwardDialog?.open) forwardDialog.close();
      pendingForward = null;
      showToast(targets.length === 1 ? 'Nachricht weitergeleitet' : `An ${targets.length} Chats weitergeleitet`);
      await onMessagesMutated?.(chatId, { stickBottom: false });
    } catch (err) {
      if (err instanceof Error && err.message === 'Unauthorized') return;
      setForwardError('Weiterleiten fehlgeschlagen — Verbindung zum Server prüfen und erneut versuchen.');
    } finally {
      if (forwardSubmitBtn) forwardSubmitBtn.disabled = false;
    }
  }

  // ---------- Message Info dialog ----------
  function openInfoDialog(msg) {
    if (!infoDialog || !infoBody || !msg) return;
    infoInvoker = menuTarget?.triggerEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    closePopovers();
    const frag = document.createDocumentFragment();

    // Preview card
    const previewCard = document.createElement('section');
    previewCard.className = 'msg-info-section';
    const previewHead = document.createElement('h3');
    previewHead.className = 'msg-info-heading';
    previewHead.textContent = 'Nachricht';
    const previewBox = document.createElement('div');
    previewBox.className = 'msg-info-preview';
    if (msg.text) {
      setEmojifiedText(previewBox, msg.text.slice(0, 400));
    } else if (msg.file) {
      setEmojifiedText(previewBox, filePreviewLabel(msg.file));
    } else {
      previewBox.textContent = '—';
    }
    previewCard.append(previewHead, previewBox);
    frag.appendChild(previewCard);

    // Status & Timestamps
    const stCard = document.createElement('section');
    stCard.className = 'msg-info-section';
    const stHead = document.createElement('h3');
    stHead.className = 'msg-info-heading';
    stHead.textContent = 'Status & Zeiten';
    const dl = document.createElement('dl');
    dl.className = 'msg-info-dl';
    const addRow = (label, value) => {
      if (!value) return;
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      dl.append(dt, dd);
    };
    addRow('Absender', msg.direction === 'outbound' ? 'Du' : msg.sender?.name || msg.sender?.identity || 'Kontakt');
    if (msg.sender?.identity) addRow('Threema-ID', msg.sender.identity);
    addRow('Erstellt', formatFullDateTime(msg.status?.createdAt));
    if (msg.status?.receivedAt) addRow('Empfangen', formatFullDateTime(msg.status.receivedAt));
    if (msg.status?.sentAt) addRow('Gesendet', formatFullDateTime(msg.status.sentAt));
    if (msg.status?.deliveredAt) addRow('Zugestellt', formatFullDateTime(msg.status.deliveredAt));
    if (msg.status?.readAt) addRow('Gelesen', formatFullDateTime(msg.status.readAt));
    if (msg.status?.editedAt) addRow('Zuletzt bearbeitet', formatFullDateTime(msg.status.editedAt));
    if (msg.status?.errorAt) addRow('Fehler', formatFullDateTime(msg.status.errorAt));
    stCard.append(stHead, dl);
    frag.appendChild(stCard);

    // Reactions detail
    if (Array.isArray(msg.reactions) && msg.reactions.length > 0) {
      const rxCard = document.createElement('section');
      rxCard.className = 'msg-info-section';
      const rxHead = document.createElement('h3');
      rxHead.className = 'msg-info-heading';
      rxHead.textContent = 'Reaktionen';
      const list = document.createElement('ul');
      list.className = 'msg-info-list';
      for (const rx of msg.reactions) {
        if (Array.isArray(rx.senders) && rx.senders.length > 0) {
          for (const s of rx.senders) {
            const li = document.createElement('li');
            li.className = 'msg-info-rx-row';
            const em = document.createElement('span');
            em.className = 'msg-info-rx-emoji';
            setEmojifiedText(em, rx.emoji);
            const who = document.createElement('span');
            who.className = 'msg-info-rx-name';
            setEmojifiedText(who, s.isSelf ? 'Du' : s.name || s.identity || 'Kontakt');
            const when = document.createElement('span');
            when.className = 'msg-info-rx-time';
            when.textContent = s.at ? formatFullDateTime(s.at) : '';
            li.append(em, who, when);
            list.appendChild(li);
          }
        } else {
          const li = document.createElement('li');
          li.className = 'msg-info-rx-row';
          const em = document.createElement('span');
          em.className = 'msg-info-rx-emoji';
          setEmojifiedText(em, rx.emoji);
          const who = document.createElement('span');
          who.className = 'msg-info-rx-name';
          who.textContent = `${rx.count}×${rx.byMe ? ' (inkl. Du)' : ''}`;
          li.append(em, who);
          list.appendChild(li);
        }
      }
      rxCard.append(rxHead, list);
      frag.appendChild(rxCard);
    }

    // Edit history
    if (Array.isArray(msg.history) && msg.history.length > 0) {
      const histCard = document.createElement('section');
      histCard.className = 'msg-info-section';
      const histHead = document.createElement('h3');
      histHead.className = 'msg-info-heading';
      histHead.textContent = 'Bearbeitungshistorie';
      const list = document.createElement('ul');
      list.className = 'msg-info-list';
      for (const h of msg.history) {
        const li = document.createElement('li');
        li.className = 'msg-info-history-row';
        const txt = document.createElement('div');
        txt.className = 'msg-info-history-text';
        setEmojifiedText(txt, h.text);
        li.appendChild(txt);
        if (h.editedAt) {
          const ts = document.createElement('div');
          ts.className = 'msg-info-history-time';
          ts.textContent = formatFullDateTime(h.editedAt);
          li.appendChild(ts);
        }
        list.appendChild(li);
      }
      histCard.append(histHead, list);
      frag.appendChild(histCard);
    }

    infoBody.replaceChildren(frag);
    if (!infoDialog.open) {
      infoDialog.showModal();
    }
  }

  // ---------- Full Emoji Picker Popover (reusable for reactions & composer) ----------
  let activeEmojiCategory = 'recent';
  const ALL_SHORTCODE_ENTRIES = Object.entries(EMOJI_SHORTCODES);

  function renderEmojiPickerGrid() {
    if (!reactionPickerGrid) return;
    const q = (reactionPickerSearch?.value || '').trim().toLowerCase();
    let emojis = [];
    if (q) {
      const seen = new Set();
      for (const [code, em] of ALL_SHORTCODE_ENTRIES) {
        if (code.includes(q) && !seen.has(em)) {
          seen.add(em);
          emojis.push(em);
          if (emojis.length >= 96) break;
        }
      }
    } else if (activeEmojiCategory === 'recent') {
      const recent = loadRecentReactions();
      const base = CURATED_PICKER_GROUPS[0].emojis;
      emojis = [...new Set([...recent, ...base])];
    } else {
      const grp = CURATED_PICKER_GROUPS.find((g) => g.id === activeEmojiCategory) || CURATED_PICKER_GROUPS[0];
      emojis = grp.emojis;
    }

    const frag = document.createDocumentFragment();
    if (emojis.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'emoji-picker-empty';
      empty.textContent = 'Kein Emoji gefunden.';
      frag.appendChild(empty);
    } else {
      for (const em of emojis) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'emoji-picker-cell';
        btn.title = em;
        btn.setAttribute('aria-label', em);
        setEmojifiedText(btn, em);
        btn.addEventListener('click', () => {
          const target = pickerTarget;
          if (!target) return;
          if (typeof target.onSelectEmoji === 'function') {
            target.onSelectEmoji(em);
            closePopovers();
          } else {
            void toggleReaction(target.chatId, target.msg, em);
          }
        });
        frag.appendChild(btn);
      }
    }
    reactionPickerGrid.replaceChildren(frag);
  }

  function renderEmojiPickerTabs() {
    if (!reactionPickerTabs) return;
    const focusedCat =
      document.activeElement instanceof HTMLElement && reactionPickerTabs.contains(document.activeElement)
        ? document.activeElement.dataset.category || null
        : null;
    const frag = document.createDocumentFragment();
    for (const grp of CURATED_PICKER_GROUPS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'emoji-picker-tab' + (grp.id === activeEmojiCategory ? ' is-active' : '');
      btn.dataset.category = grp.id;
      btn.textContent = grp.label;
      btn.setAttribute('aria-pressed', String(grp.id === activeEmojiCategory));
      btn.addEventListener('click', () => {
        activeEmojiCategory = grp.id;
        if (reactionPickerSearch) reactionPickerSearch.value = '';
        renderEmojiPickerTabs();
        renderEmojiPickerGrid();
      });
      frag.appendChild(btn);
    }
    reactionPickerTabs.replaceChildren(frag);
    if (focusedCat) {
      const nextFocus = reactionPickerTabs.querySelector(`[data-category="${CSS.escape(focusedCat)}"]`);
      if (nextFocus instanceof HTMLElement) nextFocus.focus({ preventScroll: true });
    }
  }

  function openEmojiPicker({ chatId = null, msg = null, anchorRect, sourceEl = null, onSelectEmoji = null }) {
    if (!reactionPickerPopover) return;
    if (menuPopover?.matches?.(':popover-open')) {
      try {
        menuPopover.hidePopover();
      } catch {
        // ignore
      }
    }
    const triggerEl = sourceEl || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    pickerTarget = { chatId, msg, onSelectEmoji, triggerEl };
    if (reactionPickerSearch) reactionPickerSearch.value = '';
    renderEmojiPickerTabs();
    renderEmojiPickerGrid();

    let anchorNode = sourceEl;
    if (!anchorNode && anchorEl && anchorRect) {
      anchorEl.style.left = `${Math.round(anchorRect.left)}px`;
      anchorEl.style.top = `${Math.round(anchorRect.bottom)}px`;
      anchorNode = anchorEl;
    }

    try {
      if (!isMobileSheetViewport() && anchorNode) {
        reactionPickerPopover.showPopover({ source: anchorNode });
      } else {
        reactionPickerPopover.showPopover();
      }
    } catch {
      reactionPickerPopover.showPopover();
    }

    if (isMobileSheetViewport()) {
      reactionPickerPopover.style.left = '';
      reactionPickerPopover.style.top = '';
    } else if (!supportsAnchorPos) {
      const rect = anchorRect || anchorNode?.getBoundingClientRect() || { left: 20, right: 20, top: 80, bottom: 80 };
      clampPopoverToViewport(reactionPickerPopover, rect);
    }
    if (!window.matchMedia?.('(pointer: coarse)').matches) {
      reactionPickerSearch?.focus();
    }
  }

  // ---------- Context / Hover Popover Menu ----------
  function openMessageMenu({ chatId, msg, sourceEl = null, rowEl = null, point = null, keyboard = false, fromTouchLongPress = false }) {
    if (!menuPopover || !menuItemsGroup || !menuQuickRow) return;
    const caps = computeMessageCapabilities(msg, { readOnly: Boolean(isActiveChatReadOnly?.()) });
    const canNativeShare = caps.canShare && typeof navigator !== 'undefined' && typeof navigator.share === 'function';
    const hasAnyAction =
      caps.canReact ||
      caps.canReply ||
      caps.canEdit ||
      caps.canForward ||
      caps.canCopy ||
      canNativeShare ||
      caps.canStar ||
      caps.canShowInfo ||
      caps.canDeleteLocal;
    if (!hasAnyAction) return;

    closePopovers();
    const resolvedRow = rowEl || sourceEl?.closest?.('.msg-row') || null;
    menuTarget = { chatId, msg, triggerEl: sourceEl, rowEl: resolvedRow };
    setMenuRowHighlight(resolvedRow);

    // 1. Quick-reaction bar (static slot order preserves spatial muscle memory; recents stay in picker)
    menuQuickRow.hidden = !caps.canReact;
    if (caps.canReact) {
      const myReactions = new Set((msg.reactions || []).filter((r) => r.byMe).map((r) => r.emoji));
      const rxFrag = document.createDocumentFragment();
      for (const em of QUICK_REACTIONS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'msg-quick-rx-btn' + (myReactions.has(em) ? ' is-active' : '');
        btn.title = `Mit ${em} reagieren`;
        btn.setAttribute('aria-label', `Mit ${em} reagieren`);
        btn.setAttribute('aria-pressed', String(myReactions.has(em)));
        setEmojifiedText(btn, em);
        btn.addEventListener('click', () => void toggleReaction(chatId, msg, em));
        rxFrag.appendChild(btn);
      }
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'msg-quick-rx-btn msg-quick-rx-more';
      moreBtn.setAttribute('aria-label', 'Weitere Emojis');
      moreBtn.title = 'Weitere Emojis';
      moreBtn.textContent = '+';
      moreBtn.addEventListener('click', () => {
        const rect = menuPopover.getBoundingClientRect();
        openEmojiPicker({ chatId, msg, anchorRect: rect });
      });
      rxFrag.appendChild(moreBtn);
      menuQuickRow.replaceChildren(rxFrag);
    }

    // 2. Menu items inside focusgroup="menu nomemory"
    const frag = document.createDocumentFragment();
    const addItem = ({ id, label, iconPaths, iconFill = 'none', danger = false, checked = null, onClick }) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'msg-menu-item' + (danger ? ' is-danger' : '') + (checked ? ' is-checked' : '');
      btn.dataset.action = id;
      if (checked !== null) {
        btn.setAttribute('role', 'menuitemcheckbox');
        btn.setAttribute('aria-checked', String(Boolean(checked)));
      }
      const ico = document.createElement('span');
      ico.className = 'msg-menu-icon';
      ico.appendChild(makeIcon(iconPaths, 16, { fill: iconFill }));
      const lbl = document.createElement('span');
      lbl.textContent = label;
      btn.append(ico, lbl);
      if (checked !== null) {
        const mark = document.createElement('span');
        mark.className = 'msg-menu-check';
        mark.setAttribute('aria-hidden', 'true');
        mark.textContent = checked ? '✓' : '';
        btn.appendChild(mark);
      }
      btn.addEventListener('click', onClick);
      frag.appendChild(btn);
    };

    if (caps.canReply) {
      addItem({
        id: 'reply',
        label: 'Antworten',
        iconPaths: ['M9 17l-5-5 5-5', 'M20 18v-2a4 4 0 0 0-4-4H4'],
        onClick: () => startReply(chatId, msg),
      });
    }
    if (caps.canReact) {
      addItem({
        id: 'react',
        label: 'Reaktion wählen…',
        iconPaths: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M8 14s1.5 2 4 2 4-2 4-2', 'M9 9h.01', 'M15 9h.01'],
        onClick: () => {
          const rect = menuPopover.getBoundingClientRect();
          openEmojiPicker({ chatId, msg, anchorRect: rect });
        },
      });
    }
    if (caps.canForward) {
      addItem({
        id: 'forward',
        label: 'Weiterleiten…',
        iconPaths: ['M15 17l5-5-5-5', 'M4 18v-2a4 4 0 0 1 4-4h12'],
        onClick: () => openForwardDialog(chatId, msg),
      });
    }
    if (caps.canCopy) {
      addItem({
        id: 'copy',
        label: 'Text kopieren',
        iconPaths: ['M9 9h11v11H9z', 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1'],
        onClick: () => void copyMessageText(msg),
      });
    }
    if (canNativeShare) {
      addItem({
        id: 'share',
        label: 'Teilen…',
        iconPaths: ['M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8', 'M16 6l-4-4-4 4', 'M12 2v13'],
        onClick: () => void shareMessage(chatId, msg),
      });
    }
    if (caps.canStar) {
      const starred = Boolean(isMessageStarred?.(chatId, String(msg.id)));
      addItem({
        id: 'star',
        label: 'Mit Stern markieren',
        iconPaths: ['M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z'],
        iconFill: starred ? 'currentColor' : 'none',
        checked: starred,
        onClick: () => void toggleStar(chatId, msg),
      });
    }
    if (caps.canEdit) {
      addItem({
        id: 'edit',
        label: 'Bearbeiten',
        iconPaths: ['M12 20h9', 'M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z'],
        onClick: () => startEdit(chatId, msg),
      });
    }
    if (caps.canShowInfo) {
      addItem({
        id: 'info',
        label: 'Nachrichten-Info',
        iconPaths: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 16v-4', 'M12 8h.01'],
        onClick: () => openInfoDialog(msg),
      });
    }
    if (caps.canDeleteLocal) {
      if (frag.childNodes.length > 0) {
        frag.appendChild(document.createElement('hr'));
      }
      addItem({
        id: 'delete',
        label: caps.canDeleteEveryone ? 'Löschen…' : 'Lokal löschen…',
        iconPaths: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
        danger: true,
        onClick: () => openDeleteDialog(chatId, msg),
      });
    }

    menuItemsGroup.replaceChildren(frag);
    syncMenuRoles?.();

    let anchorNode = sourceEl;
    let anchorRect;
    if (point && anchorEl) {
      anchorEl.style.left = `${Math.round(point.x)}px`;
      anchorEl.style.top = `${Math.round(point.y)}px`;
      anchorNode = anchorEl;
      anchorRect = { left: point.x, right: point.x, top: point.y, bottom: point.y };
    } else if (sourceEl) {
      anchorRect = sourceEl.getBoundingClientRect();
    } else {
      anchorRect = { left: 20, right: 20, top: 80, bottom: 80 };
    }

    if (fromTouchLongPress) {
      // Guard against Blink's popover="auto" light-dismiss firing when the holding finger lifts
      pendingGestureReopen = {
        anchorNode,
        anchorRect,
        rowEl: resolvedRow,
        expiresAt: Date.now() + 900,
      };
    }

    try {
      if (!isMobileSheetViewport() && anchorNode) {
        menuPopover.showPopover({ source: anchorNode });
      } else {
        menuPopover.showPopover();
      }
    } catch {
      menuPopover.showPopover();
    }

    if (isMobileSheetViewport()) {
      menuPopover.style.left = '';
      menuPopover.style.top = '';
    } else if (!supportsAnchorPos) {
      clampPopoverToViewport(menuPopover, anchorRect);
    }

    if (keyboard) {
      const firstItem = menuItemsGroup.querySelector('button');
      firstItem?.focus({ preventScroll: true });
    }
  }

  // ---------- Bubble decorators called by buildMessageRowElement ----------
  function buildQuoteElement(quote) {
    if (!quote) return null;
    const block = document.createElement(quote.id && !quote.notFound && !quote.deleted ? 'button' : 'div');
    if (block.tagName === 'BUTTON') {
      block.type = 'button';
      block.addEventListener('click', (ev) => {
        ev.stopPropagation();
        onJumpToMessage?.(quote.id);
      });
    }
    block.className = 'bubble-quote';
    if (quote.notFound || quote.deleted) {
      const p = document.createElement('span');
      p.className = 'bubble-quote-text is-muted';
      p.textContent = quote.deleted ? 'Gelöschte Nachricht' : 'Originalnachricht nicht verfügbar';
      block.appendChild(p);
      return block;
    }
    const who = document.createElement('span');
    who.className = 'bubble-quote-sender';
    setEmojifiedText(who, quote.senderName || 'Nachricht');
    const preview = document.createElement('span');
    preview.className = 'bubble-quote-text';
    const previewStr = quote.text
      ? quote.text
      : quote.fileType
        ? filePreviewLabel({ type: quote.fileType, name: quote.fileName })
        : 'Nachricht';
    setEmojifiedText(preview, previewStr);
    block.append(who, preview);
    return block;
  }

  function buildReactionsElement(chatId, msg) {
    if (!Array.isArray(msg.reactions) || msg.reactions.length === 0) return null;
    const caps = computeMessageCapabilities(msg, { readOnly: Boolean(isActiveChatReadOnly?.()) });
    const rxWrap = document.createElement('div');
    rxWrap.className = 'bubble-reactions';

    for (const rx of msg.reactions) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'reaction-chip' + (rx.byMe ? ' is-mine' : '');
      chip.setAttribute('aria-pressed', String(Boolean(rx.byMe)));
      const senderNames = Array.isArray(rx.senders)
        ? rx.senders.map((s) => (s.isSelf ? 'Du' : s.name || s.identity || '')).filter(Boolean)
        : [];
      chip.title =
        senderNames.length > 0
          ? `${rx.emoji} ${senderNames.join(', ')} (Klick zum Umschalten)`
          : `${rx.emoji} ${rx.count} (Klick zum Umschalten)`;
      setEmojifiedText(chip, rx.count > 1 ? `${rx.emoji} ${rx.count}` : rx.emoji);
      if (caps.canReact) {
        chip.addEventListener('click', (ev) => {
          ev.stopPropagation();
          void toggleReaction(chatId, msg, rx.emoji);
        });
      } else {
        chip.disabled = true;
      }
      rxWrap.appendChild(chip);
    }

    if (caps.canReact) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'reaction-chip reaction-chip-add';
      addBtn.title = 'Reaktion hinzufügen';
      addBtn.setAttribute('aria-label', 'Reaktion hinzufügen');
      addBtn.textContent = '+';
      addBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openEmojiPicker({ chatId, msg, sourceEl: addBtn, anchorRect: addBtn.getBoundingClientRect() });
      });
      rxWrap.appendChild(addBtn);
    }

    return rxWrap;
  }

  function attachRowInteractions(row, bubble, chatId, msg) {
    if (!menuPopover && !reactionPickerPopover && !actionBar) {
      return;
    }
    const caps = computeMessageCapabilities(msg, { readOnly: Boolean(isActiveChatReadOnly?.()) });
    if (!caps.canReact && !caps.canDeleteLocal && !caps.canCopy && !caps.canShowInfo) {
      return;
    }

    // Hover / keyboard-focus floating action toolbar beside bubble (desktop)
    const toolbar = document.createElement('div');
    toolbar.className = 'msg-hover-bar';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Nachrichtenaktionen');

    if (caps.canReact) {
      const reactBtn = document.createElement('button');
      reactBtn.type = 'button';
      reactBtn.className = 'msg-hover-btn msg-hover-btn-react';
      reactBtn.title = 'Reagieren';
      reactBtn.setAttribute('aria-label', 'Reagieren');
      reactBtn.appendChild(
        makeIcon(['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M8 14s1.5 2 4 2 4-2 4-2', 'M9 9h.01', 'M15 9h.01'], 15),
      );
      reactBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        openEmojiPicker({ chatId, msg, sourceEl: reactBtn, anchorRect: reactBtn.getBoundingClientRect() });
      });
      toolbar.appendChild(reactBtn);
    }

    if (caps.canReply) {
      const replyBtn = document.createElement('button');
      replyBtn.type = 'button';
      replyBtn.className = 'msg-hover-btn msg-hover-btn-reply';
      replyBtn.title = 'Antworten';
      replyBtn.setAttribute('aria-label', 'Antworten');
      replyBtn.appendChild(makeIcon(['M9 17l-5-5 5-5', 'M20 18v-2a4 4 0 0 0-4-4H4'], 15));
      replyBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        startReply(chatId, msg);
      });
      toolbar.appendChild(replyBtn);
    }

    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'msg-hover-btn msg-hover-btn-more';
    moreBtn.title = 'Weitere Aktionen';
    moreBtn.setAttribute('aria-label', 'Weitere Nachrichtenaktionen');
    moreBtn.setAttribute('aria-haspopup', 'menu');
    moreBtn.appendChild(makeIcon(['M12 5h.01', 'M12 12h.01', 'M12 19h.01'], 15));
    moreBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openMessageMenu({ chatId, msg, sourceEl: moreBtn, rowEl: row, keyboard: ev.detail === 0 });
    });
    toolbar.appendChild(moreBtn);
    row.appendChild(toolbar);

    // Mobile long-press (380 ms) with movement/scroll cancel & OS-contextmenu coordination
    let lpTimer = null;
    let startX = 0;
    let startY = 0;
    let touchActive = false;
    let suppressClickUntil = 0;
    let suppressContextMenuUntil = 0;

    const cancelLp = () => {
      if (lpTimer !== null) {
        clearTimeout(lpTimer);
        lpTimer = null;
      }
      touchActive = false;
      if (activeLongPressCancel === cancelLp) {
        activeLongPressCancel = null;
      }
      bubble.classList.remove('is-longpress-pending');
    };

    const triggerTouchLongPress = (x, y) => {
      cancelLp();
      const now = Date.now();
      suppressClickUntil = now + 650;
      suppressContextMenuUntil = now + 800;
      try {
        window.getSelection()?.removeAllRanges?.();
      } catch {
        // ignore
      }
      navigator.vibrate?.(12);
      openMessageMenu({
        chatId,
        msg,
        rowEl: row,
        point: { x, y },
        fromTouchLongPress: true,
      });
    };

    // Desktop right-click & Android touch-longpress contextmenu handler
    bubble.addEventListener('contextmenu', (ev) => {
      // Suppress browser context menu right after our touch long-press already opened the sheet
      if (Date.now() < suppressContextMenuUntil) {
        ev.preventDefault();
        return;
      }
      // If Android/mobile browser fires contextmenu during an active touch hold before our timer completes,
      // hijack it cleanly to open our message menu instead of OS selection/callout.
      if (touchActive || lpTimer !== null) {
        ev.preventDefault();
        triggerTouchLongPress(ev.clientX || startX, ev.clientY || startY);
        return;
      }
      // Allow native context menu when right-clicking a link or highlighted text on desktop
      const targetEl = ev.target instanceof Element ? ev.target : ev.target?.parentElement;
      if (targetEl?.closest?.('a') || window.getSelection()?.toString().trim()) return;
      ev.preventDefault();
      openMessageMenu({ chatId, msg, rowEl: row, point: { x: ev.clientX, y: ev.clientY } });
    });

    // Prevent synthetic click after a touch long-press from activating media lightbox / bubble controls
    bubble.addEventListener(
      'click',
      (ev) => {
        if (Date.now() < suppressClickUntil) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      },
      true,
    );

    bubble.addEventListener(
      'pointerdown',
      (ev) => {
        if (ev.pointerType !== 'touch' && ev.pointerType !== 'pen') return;
        if (ev.target?.closest?.('button, a, audio, video, input')) return;
        cancelLp();
        touchActive = true;
        activeLongPressCancel = cancelLp;
        startX = ev.clientX;
        startY = ev.clientY;
        bubble.classList.add('is-longpress-pending');
        lpTimer = setTimeout(() => {
          triggerTouchLongPress(startX, startY);
        }, 380);
      },
      { passive: true },
    );
    bubble.addEventListener(
      'pointermove',
      (ev) => {
        if (lpTimer === null) return;
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 10) {
          cancelLp();
        }
      },
      { passive: true },
    );
    bubble.addEventListener(
      'pointerup',
      () => {
        cancelLp();
        if (pendingGestureReopen) {
          // Clear guard shortly after finger release so normal outside taps dismiss cleanly
          const ref = pendingGestureReopen;
          setTimeout(() => {
            if (pendingGestureReopen === ref) pendingGestureReopen = null;
          }, 120);
        }
      },
      { passive: true },
    );
    bubble.addEventListener('pointercancel', cancelLp, { passive: true });
  }

  // ---------- Wire static dialog / bar listeners ----------
  actionBarCancel?.addEventListener('click', () => {
    cancelComposerAction({ restoreDraft: true });
    composerInput?.focus();
  });

  deleteEveryoneBtn?.addEventListener('click', () => void executeDelete('everyone'));
  deleteLocalBtn?.addEventListener('click', () => void executeDelete('local'));
  deleteCancelBtn?.addEventListener('click', () => deleteDialog?.close());
  deleteCloseBtn?.addEventListener('click', () => deleteDialog?.close());
  deleteDialog?.addEventListener('close', () => {
    pendingDelete = null;
    const inv = deleteInvoker;
    deleteInvoker = null;
    if (inv && inv.isConnected) inv.focus({ preventScroll: true });
  });

  forwardSearch?.addEventListener('input', () => renderForwardList());
  forwardSubmitBtn?.addEventListener('click', () => void executeForward());
  forwardCancelBtn?.addEventListener('click', () => forwardDialog?.close());
  forwardCloseBtn?.addEventListener('click', () => forwardDialog?.close());
  forwardDialog?.addEventListener('close', () => {
    pendingForward = null;
    const inv = forwardInvoker;
    forwardInvoker = null;
    if (inv && inv.isConnected) inv.focus({ preventScroll: true });
  });

  infoCloseBtn?.addEventListener('click', () => infoDialog?.close());
  infoDialog?.addEventListener('close', () => {
    const inv = infoInvoker;
    infoInvoker = null;
    if (inv && inv.isConnected) inv.focus({ preventScroll: true });
  });

  reactionPickerSearch?.addEventListener('input', () => renderEmojiPickerGrid());
  reactionPickerSearch?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      const trigger = pickerTarget?.triggerEl;
      closePopovers();
      if (trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
    }
  });

  menuPopover?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      const trigger = menuTarget?.triggerEl;
      closePopovers();
      trigger?.focus?.({ preventScroll: true });
    }
  });

  return {
    getComposerMode: () => composerAction.mode,
    isEditing: () => composerAction.mode === 'editing',
    isReplying: () => composerAction.mode === 'replying',
    getSavedDraft: () => (composerAction.mode === 'editing' ? composerAction.savedDraft ?? '' : null),
    getActionTargetMessageId: () => (composerAction.message ? String(composerAction.message.id) : null),
    cancelComposerAction,
    resetForChatChange,
    consumeQuoteMessageId,
    submitEdit,
    buildQuoteElement,
    buildReactionsElement,
    attachRowInteractions,
    openEmojiPicker,
    openInfoDialog,
    showToast,
  };
}
