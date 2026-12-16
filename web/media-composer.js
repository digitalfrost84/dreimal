// Deep UI module for Threema 2.0 media, voice notes, polls, and @mentions.
// Zero innerHTML — strict CSP + Trusted Types compliant.
// Follows modern-web-guidance: <audio controls loading="lazy">, <video controls loading="lazy" width height>,
// <dialog closedby="any"> (+ backdrop click fallback).

import { createEmojiImg, setEmojifiedText } from './emoji-render.js';

const MENTION_TOKEN_RE = /@\[([A-Z0-9*][A-Z0-9]{7}|@{8})\]/g;

export function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function buildInlineMediaElement(chatId, msg, mediaUrl, onOpenLightbox) {
  const file = msg.file;
  if (!file) return null;
  const downloadUrl = `${mediaUrl}${mediaUrl.includes('?') ? '&' : '?'}download=1`;

  if (file.type === 'image') {
    const isSticker = file.renderingType === 'sticker';
    const img = document.createElement('img');
    img.className = isSticker ? 'bubble-media-img bubble-sticker-img' : 'bubble-media-img';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = file.name || (isSticker ? 'Sticker' : 'Bild');
    img.src = mediaUrl;
    if (!isSticker && typeof onOpenLightbox === 'function') {
      img.addEventListener('click', () => onOpenLightbox(mediaUrl, file.name || 'Bild'));
    }
    return img;
  }

  if (file.type === 'audio') {
    const wrap = document.createElement('div');
    wrap.className = 'bubble-audio-wrap';

    // modern-web-guidance (lazy-load-video-and-audio): ALWAYS include controls on <audio loading="lazy">
    const audio = document.createElement('audio');
    audio.className = 'bubble-audio-player';
    audio.controls = true;
    audio.setAttribute('loading', 'lazy');
    audio.preload = 'metadata';
    audio.src = mediaUrl;

    const meta = document.createElement('div');
    meta.className = 'bubble-media-meta';
    const durStr = formatDuration(file.duration);
    const sizeKb = Math.max(1, Math.round((file.sizeInBytes || 0) / 1024));
    const label = document.createElement('span');
    setEmojifiedText(label, durStr ? `🎤 ${durStr} · ${sizeKb} KB` : `🎤 ${file.name || 'Audio'} · ${sizeKb} KB`);
    const dl = document.createElement('a');
    dl.className = 'bubble-media-dl';
    dl.href = downloadUrl;
    dl.download = file.name || 'audio';
    dl.textContent = 'Speichern';
    meta.append(label, dl);

    wrap.append(audio, meta);
    return wrap;
  }

  if (file.type === 'video') {
    const wrap = document.createElement('div');
    wrap.className = 'bubble-video-wrap';

    // modern-web-guidance (lazy-load-video-and-audio): explicit integer width/height prevents CLS & ensures intersection
    const video = document.createElement('video');
    video.className = 'bubble-video-player';
    video.controls = true;
    video.playsInline = true;
    video.setAttribute('loading', 'lazy');
    video.preload = 'metadata';
    video.width = 480;
    video.height = 270;
    video.src = mediaUrl;

    const meta = document.createElement('div');
    meta.className = 'bubble-media-meta';
    const durStr = formatDuration(file.duration);
    const sizeMb = file.sizeInBytes >= 1024 * 1024
      ? `${(file.sizeInBytes / (1024 * 1024)).toFixed(1)} MB`
      : `${Math.max(1, Math.round((file.sizeInBytes || 0) / 1024))} KB`;
    const label = document.createElement('span');
    setEmojifiedText(label, durStr ? `🎬 ${durStr} · ${sizeMb}` : `🎬 ${file.name || 'Video'} · ${sizeMb}`);
    const dl = document.createElement('a');
    dl.className = 'bubble-media-dl';
    dl.href = downloadUrl;
    dl.download = file.name || 'video';
    dl.textContent = 'Speichern';
    meta.append(label, dl);

    wrap.append(video, meta);
    return wrap;
  }

  const link = document.createElement('a');
  link.className = 'bubble-file-link';
  link.href = downloadUrl;
  link.download = file.name || 'attachment';
  const sizeKb = Math.max(1, Math.round((file.sizeInBytes || 0) / 1024));
  const icon = createEmojiImg('📎');
  const nameSpan = document.createElement('span');
  setEmojifiedText(nameSpan, `${file.name || file.type} (${sizeKb} KB)`);
  link.append(icon, nameSpan);
  return link;
}

/**
 * Renders text while expanding Threema @[IDENTITY] / @[@@@@@@@@] mentions into styled pills,
 * delegating non-mention chunks to the existing formatter (links, *bold*, _italic_, emojis).
 */
export function appendTextWithMentions(parent, text, mentions, appendPlainSegment) {
  if (!text) return;
  MENTION_TOKEN_RE.lastIndex = 0;
  if (!MENTION_TOKEN_RE.test(text)) {
    appendPlainSegment(parent, text);
    return;
  }
  MENTION_TOKEN_RE.lastIndex = 0;
  const byId = new Map();
  if (Array.isArray(mentions)) {
    for (const m of mentions) {
      if (m && typeof m.identity === 'string') byId.set(m.identity, m);
    }
  }

  let cursor = 0;
  let match;
  while ((match = MENTION_TOKEN_RE.exec(text)) !== null) {
    if (match.index > cursor) {
      appendPlainSegment(parent, text.slice(cursor, match.index));
    }
    const id = match[1];
    const info = byId.get(id);
    const pill = document.createElement('span');
    const isEveryone = id === '@@@@@@@@' || info?.type === 'everyone';
    const isSelf = info?.type === 'self';
    pill.className = 'mention-pill' + (isEveryone || isSelf ? ' is-highlight' : '');
    const display = isEveryone ? '@alle' : `@${info?.name || id}`;
    setEmojifiedText(pill, display);
    parent.appendChild(pill);
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) {
    appendPlainSegment(parent, text.slice(cursor));
  }
}

export function buildPollElement(chatId, msg, { apiFetch, onMutated, showToast }) {
  const poll = msg.poll;
  if (!poll) return null;

  const card = document.createElement('div');
  card.className = 'bubble-poll';
  card.dataset.pollState = poll.state;

  const head = document.createElement('div');
  head.className = 'poll-head';
  const title = document.createElement('div');
  title.className = 'poll-question';
  setEmojifiedText(title, poll.description || 'Umfrage');

  const badge = document.createElement('span');
  badge.className = 'poll-badge' + (poll.state === 'closed' ? ' is-closed' : '');
  badge.textContent = poll.state === 'closed' ? 'Beendet' : poll.answerType === 'multiple' ? 'Mehrfachauswahl' : 'Einzelauswahl';
  head.append(title, badge);
  card.appendChild(head);

  const totalVotes = poll.choices.reduce((acc, c) => acc + Number(c.voteCount || 0), 0);
  const showResults = poll.state === 'closed' || poll.announceType === 'on-every-vote';

  const choicesWrap = document.createElement('div');
  choicesWrap.className = 'poll-choices';

  for (const ch of poll.choices) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'poll-choice-btn' + (ch.votedByMe ? ' is-voted' : '');
    btn.disabled = poll.state === 'closed';
    btn.setAttribute('aria-pressed', String(Boolean(ch.votedByMe)));
    btn.dataset.choiceId = String(ch.choiceId);

    const pct = showResults && totalVotes > 0 ? Math.round((ch.voteCount / totalVotes) * 100) : 0;
    const bar = document.createElement('span');
    bar.className = 'poll-choice-bar';
    bar.style.width = `${pct}%`;
    bar.setAttribute('aria-hidden', 'true');

    const row = document.createElement('span');
    row.className = 'poll-choice-row';
    const mark = document.createElement('span');
    mark.className = 'poll-choice-mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.textContent = ch.votedByMe ? '✓' : '';

    const label = document.createElement('span');
    label.className = 'poll-choice-label';
    setEmojifiedText(label, ch.description);

    row.append(mark, label);
    if (showResults) {
      const count = document.createElement('span');
      count.className = 'poll-choice-count';
      count.textContent = `${ch.voteCount} (${pct}%)`;
      row.appendChild(count);
    }

    btn.append(bar, row);
    if (poll.state === 'open') {
      btn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        let nextSelected;
        if (poll.answerType === 'multiple') {
          const cur = new Set(poll.choices.filter((c) => c.votedByMe).map((c) => c.choiceId));
          if (cur.has(ch.choiceId)) cur.delete(ch.choiceId);
          else cur.add(ch.choiceId);
          nextSelected = Array.from(cur);
        } else {
          nextSelected = ch.votedByMe ? [] : [ch.choiceId];
        }
        btn.disabled = true;
        try {
          const res = await apiFetch(
            `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/poll-vote`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ choiceIds: nextSelected }),
            },
          );
          if (!res.ok) {
            const err = await res.json().catch(() => ({}));
            showToast?.(err?.error?.message || 'Abstimmung fehlgeschlagen');
            btn.disabled = false;
            return;
          }
          await onMutated?.(chatId);
        } catch {
          showToast?.('Abstimmung fehlgeschlagen');
          btn.disabled = false;
        }
      });
    }
    choicesWrap.appendChild(btn);
  }
  card.appendChild(choicesWrap);

  const foot = document.createElement('div');
  foot.className = 'poll-footer';
  const stats = document.createElement('span');
  const n = Number(poll.numberOfParticipants || 0);
  stats.textContent = `${n} ${n === 1 ? 'Teilnehmer' : 'Teilnehmer'} · ${poll.announceType === 'on-close' && poll.state === 'open' ? 'Ergebnis nach Abschluss' : `${totalVotes} Stimmen`}`;
  foot.appendChild(stats);

  if (poll.state === 'open' && poll.isCreator) {
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'poll-close-btn';
    closeBtn.textContent = 'Beenden';
    closeBtn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      closeBtn.disabled = true;
      try {
        const res = await apiFetch(
          `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/poll-close`,
          { method: 'POST' },
        );
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          showToast?.(err?.error?.message || 'Beenden fehlgeschlagen');
          closeBtn.disabled = false;
          return;
        }
        showToast?.('Umfrage beendet');
        await onMutated?.(chatId);
      } catch {
        showToast?.('Beenden fehlgeschlagen');
        closeBtn.disabled = false;
      }
    });
    foot.appendChild(closeBtn);
  }
  card.appendChild(foot);
  return card;
}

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

export function createPollCreatorController({ apiFetch, getActiveChatId, onCreated, showToast }) {
  const dialog = document.getElementById('poll-create-dialog');
  const closeBtn = document.getElementById('poll-create-close');
  const cancelBtn = document.getElementById('poll-create-cancel');
  const form = document.getElementById('poll-create-form');
  const questionInput = document.getElementById('poll-question-input');
  const choicesList = document.getElementById('poll-choices-inputs');
  const addChoiceBtn = document.getElementById('poll-add-choice-btn');
  const multiCheckbox = document.getElementById('poll-multi-checkbox');
  const onCloseCheckbox = document.getElementById('poll-onclose-checkbox');
  const submitBtn = document.getElementById('poll-create-submit');

  installDialogFallback(dialog);

  let choiceValues = ['', ''];

  function renderChoiceInputs() {
    if (!choicesList) return;
    const frag = document.createDocumentFragment();
    choiceValues.forEach((val, idx) => {
      const row = document.createElement('div');
      row.className = 'poll-input-row';

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'forward-search-input';
      input.placeholder = `Option ${idx + 1}`;
      input.maxLength = 200;
      input.value = val;
      input.required = idx < 2;
      input.addEventListener('input', () => {
        choiceValues[idx] = input.value;
      });
      row.appendChild(input);

      if (choiceValues.length > 2) {
        const rem = document.createElement('button');
        rem.type = 'button';
        rem.className = 'icon-btn';
        rem.setAttribute('aria-label', `Option ${idx + 1} entfernen`);
        rem.textContent = '✕';
        rem.addEventListener('click', () => {
          choiceValues.splice(idx, 1);
          renderChoiceInputs();
        });
        row.appendChild(rem);
      }
      frag.appendChild(row);
    });
    choicesList.replaceChildren(frag);
    if (addChoiceBtn) addChoiceBtn.hidden = choiceValues.length >= 20;
  }

  function open() {
    if (!dialog || !getActiveChatId()) return;
    choiceValues = ['', ''];
    if (questionInput) questionInput.value = '';
    if (multiCheckbox) multiCheckbox.checked = false;
    if (onCloseCheckbox) onCloseCheckbox.checked = false;
    renderChoiceInputs();
    if (!dialog.open) dialog.showModal();
    questionInput?.focus();
  }

  addChoiceBtn?.addEventListener('click', () => {
    if (choiceValues.length >= 20) return;
    choiceValues.push('');
    renderChoiceInputs();
    const inputs = choicesList?.querySelectorAll('input');
    inputs?.[inputs.length - 1]?.focus();
  });

  closeBtn?.addEventListener('click', () => dialog?.close());
  cancelBtn?.addEventListener('click', () => dialog?.close());

  form?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const chatId = getActiveChatId();
    if (!chatId) return;
    const description = (questionInput?.value || '').trim();
    const choices = choiceValues.map((c) => c.trim()).filter((c) => c.length > 0);
    if (!description || choices.length < 2) {
      showToast?.('Bitte Frage und mindestens 2 Optionen eingeben');
      return;
    }
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/polls`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          description,
          choices,
          answerType: multiCheckbox?.checked ? 'multiple' : 'single',
          announceType: onCloseCheckbox?.checked ? 'on-close' : 'on-every-vote',
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast?.(err?.error?.message || `Umfrage fehlgeschlagen (${res.status})`);
        return;
      }
      dialog?.close();
      showToast?.('Umfrage gesendet');
      await onCreated?.(chatId);
    } catch {
      showToast?.('Umfrage konnte nicht gesendet werden');
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  return { open };
}

export function createVoiceNoteRecorder({
  getActiveChatId,
  onSendAudioBlob,
  showToast,
}) {
  const btn = document.getElementById('voice-record-btn');
  const bar = document.getElementById('voice-record-bar');
  const timerEl = document.getElementById('voice-record-timer');
  const cancelBtn = document.getElementById('voice-record-cancel');
  const sendBtn = document.getElementById('voice-record-send');

  let recorder = null;
  let stream = null;
  let chunks = [];
  let startedAt = 0;
  let timerId = null;
  let recordingChatId = null;
  let discardOnStop = false;

  const supported =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== 'undefined';

  if (btn) {
    btn.hidden = !supported;
  }

  function pickMimeType() {
    const candidates = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    for (const mime of candidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(mime)) {
        return mime;
      }
    }
    return '';
  }

  function cleanupUi() {
    clearInterval(timerId);
    timerId = null;
    if (bar) bar.hidden = true;
    if (btn) {
      btn.classList.remove('is-recording');
      btn.setAttribute('aria-pressed', 'false');
    }
    if (stream) {
      for (const t of stream.getTracks()) t.stop();
      stream = null;
    }
    recorder = null;
    chunks = [];
    recordingChatId = null;
  }

  function cancel() {
    if (!recorder) {
      cleanupUi();
      return;
    }
    discardOnStop = true;
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch {
      cleanupUi();
    }
  }

  function stopAndSend() {
    if (!recorder) return;
    discardOnStop = false;
    try {
      if (recorder.state !== 'inactive') recorder.stop();
    } catch {
      cleanupUi();
    }
  }

  async function start() {
    if (!supported) return;
    if (recorder) {
      stopAndSend();
      return;
    }
    const chatId = getActiveChatId();
    if (!chatId) return;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      showToast?.('Mikrofonzugriff verweigert');
      return;
    }
    const mimeType = pickMimeType();
    chunks = [];
    discardOnStop = false;
    recordingChatId = chatId;
    startedAt = Date.now();

    try {
      recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    } catch {
      cleanupUi();
      showToast?.('Audioaufnahme wird in diesem Browser nicht unterstützt');
      return;
    }

    recorder.addEventListener('dataavailable', (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    });

    recorder.addEventListener('stop', () => {
      const targetChat = recordingChatId;
      const shouldDiscard = discardOnStop;
      const durationSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      const finalMime = recorder?.mimeType || mimeType || 'audio/ogg';
      const blob = new Blob(chunks, { type: finalMime });
      cleanupUi();
      if (!shouldDiscard && targetChat && blob.size > 0) {
        void onSendAudioBlob(targetChat, blob, durationSec, finalMime);
      }
    });

    recorder.start(250);
    if (bar) bar.hidden = false;
    if (timerEl) timerEl.textContent = '0:00';
    if (btn) {
      btn.classList.add('is-recording');
      btn.setAttribute('aria-pressed', 'true');
    }
    timerId = setInterval(() => {
      if (timerEl) {
        timerEl.textContent = formatDuration((Date.now() - startedAt) / 1000);
      }
    }, 250);
  }

  btn?.addEventListener('click', () => void start());
  cancelBtn?.addEventListener('click', () => cancel());
  sendBtn?.addEventListener('click', () => stopAndSend());

  return {
    isRecording: () => Boolean(recorder),
    start,
    cancel,
    stopAndSend,
  };
}

export function createMentionAutocomplete({
  composerInput,
  popoverEl,
  apiFetch,
  getActiveConversation,
  getRenderedMessages,
  onInsert,
}) {
  const state = {
    open: false,
    start: -1,
    end: -1,
    matches: [],
    selectedIndex: 0,
  };

  const memberCache = new Map(); // chatId -> [{ identity, name }]

  async function ensureGroupMembers(chatId) {
    if (memberCache.has(chatId)) return memberCache.get(chatId);
    const list = [];
    const seen = new Set();

    // Try /details endpoint if supported by server
    try {
      const res = await apiFetch(`/v1/conversations/${encodeURIComponent(chatId)}/details`);
      if (res.ok) {
        const data = await res.json();
        const members = Array.isArray(data?.members) ? data.members : [];
        for (const m of members) {
          if (m?.identity && !m.isSelf && !seen.has(m.identity)) {
            seen.add(m.identity);
            list.push({ identity: m.identity, name: m.displayName || m.identity });
          }
        }
      }
    } catch {
      // Fallback below
    }

    // Supplement with senders observed in rendered messages
    for (const msg of getRenderedMessages?.(chatId) || []) {
      const id = msg?.sender?.identity;
      if (id && msg.direction === 'inbound' && !seen.has(id)) {
        seen.add(id);
        list.push({ identity: id, name: msg.sender.name || id });
      }
    }
    memberCache.set(chatId, list);
    return list;
  }

  function close() {
    state.open = false;
    state.matches = [];
    state.start = -1;
    state.end = -1;
    state.selectedIndex = 0;
    if (popoverEl) {
      popoverEl.hidden = true;
      popoverEl.replaceChildren();
    }
  }

  function render() {
    if (!popoverEl) return;
    if (!state.open || state.matches.length === 0) {
      popoverEl.hidden = true;
      popoverEl.replaceChildren();
      return;
    }
    const frag = document.createDocumentFragment();
    state.matches.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'emoji-option' + (idx === state.selectedIndex ? ' active' : '');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(idx === state.selectedIndex));

      const name = document.createElement('span');
      name.className = 'mention-opt-name';
      setEmojifiedText(name, `@${item.name}`);

      const id = document.createElement('span');
      id.className = 'emoji-code';
      id.textContent = item.identity === '@@@@@@@@' ? 'Alle Mitglieder' : item.identity;

      btn.append(name, id);
      btn.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        apply(idx);
      });
      frag.appendChild(btn);
    });
    popoverEl.replaceChildren(frag);
    popoverEl.hidden = false;
  }

  function apply(index) {
    const picked = state.matches[index];
    if (!picked || state.start < 0 || !composerInput) return false;
    const token = `@[${picked.identity}] `;
    const val = composerInput.value;
    const nextVal = val.slice(0, state.start) + token + val.slice(state.end);
    composerInput.value = nextVal;
    const pos = state.start + token.length;
    composerInput.setSelectionRange(pos, pos);
    close();
    onInsert?.();
    return true;
  }

  async function handleInput() {
    const conv = getActiveConversation?.();
    if (!conv || conv.type !== 'group' || !composerInput) {
      close();
      return;
    }
    const pos = composerInput.selectionStart ?? 0;
    if (pos !== (composerInput.selectionEnd ?? pos)) {
      close();
      return;
    }
    const before = composerInput.value.slice(0, pos);
    const m = /(?:^|\s)@([^\s@\]]{0,24})$/.exec(before);
    if (!m) {
      close();
      return;
    }
    const q = m[1].toLowerCase();
    const start = pos - m[1].length - 1;
    const members = await ensureGroupMembers(conv.chatId);
    const candidates = [{ identity: '@@@@@@@@', name: 'alle' }, ...members];
    const matches = candidates
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.identity.toLowerCase().includes(q))
      .slice(0, 8);
    if (matches.length === 0) {
      close();
      return;
    }
    state.open = true;
    state.start = start;
    state.end = pos;
    state.matches = matches;
    state.selectedIndex = 0;
    render();
  }

  function handleKeydown(ev) {
    if (!state.open) return false;
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      state.selectedIndex = (state.selectedIndex + 1) % state.matches.length;
      render();
      return true;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      state.selectedIndex = (state.selectedIndex - 1 + state.matches.length) % state.matches.length;
      render();
      return true;
    }
    if (ev.key === 'Enter' || ev.key === 'Tab') {
      ev.preventDefault();
      apply(state.selectedIndex);
      return true;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
      return true;
    }
    return false;
  }

  return {
    isOpen: () => state.open,
    handleInput,
    handleKeydown,
    close,
  };
}
