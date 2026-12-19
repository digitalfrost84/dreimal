// Deep UI module for Threema 2.0 media, voice notes, polls, and @mentions.
// Zero innerHTML — strict CSP + Trusted Types compliant.
// Uses native web APIs: <audio controls loading="lazy">, <video controls loading="lazy" width height>,
// <dialog closedby="any"> (+ backdrop click fallback).

import { createEmojiImg, setEmojifiedText } from './emoji-render.js';

const MENTION_TOKEN_RE = /@\[([A-Z0-9*][A-Z0-9]{7}|@{8})\]/g;

const PLAYABLE_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/mpg',
  'audio/x-mp3',
  'audio/mpeg3',
  'audio/mp4',
  'audio/x-m4a',
  'audio/m4a',
  'audio/aac',
  'audio/aacp',
  'audio/x-aac',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/vnd.wave',
  'audio/ogg',
  'audio/opus',
  'audio/flac',
  'audio/x-flac',
  'audio/webm',
]);

const PLAYABLE_AUDIO_EXTS = new Set([
  'mp3',
  'mpga',
  'mp2',
  'm4a',
  'aac',
  'wav',
  'wave',
  'ogg',
  'oga',
  'opus',
  'flac',
  'weba',
]);

const PLAYABLE_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/x-m4v',
  'video/webm',
  'video/ogg',
]);

const PLAYABLE_VIDEO_EXTS = new Set(['mp4', 'm4v', 'webm', 'ogv']);

const AUDIO_PLAYBACK_RATES = [1, 1.25, 1.5, 2];
const MAX_ACTIVE_MEDIA_BLOBS = 8;
const activeMediaBlobUrls = [];

let mediaPreloadObserver = null;
let mediaPreloadRoot = null;

function registerMediaBlobUrl(blob) {
  const url = URL.createObjectURL(blob);
  activeMediaBlobUrls.push(url);
  while (activeMediaBlobUrls.length > MAX_ACTIVE_MEDIA_BLOBS) {
    const evicted = activeMediaBlobUrls.shift();
    if (evicted) {
      try {
        URL.revokeObjectURL(evicted);
      } catch {
        // ignore
      }
    }
  }
  return url;
}

export function revokeInlineMediaBlobs() {
  while (activeMediaBlobUrls.length > 0) {
    const url = activeMediaBlobUrls.pop();
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Defer metadata probing until the media bubble approaches `#messages-scroll` without using
 * experimental `<audio loading="lazy">`, which deadlocks at 0:00/0:00 inside `content-visibility: auto`
 * sub-scrollers in Edge 150+ WebView2 on Windows.
 */
function observeDeferredMediaPreload(mediaEl) {
  const promoteToAuto = () => {
    mediaPreloadObserver?.unobserve?.(mediaEl);
    if (mediaEl.preload === 'none') {
      mediaEl.preload = 'auto';
    }
  };
  mediaEl.addEventListener('pointerdown', promoteToAuto, { once: true, passive: true });
  mediaEl.addEventListener('focus', promoteToAuto, { once: true, passive: true });

  if (typeof IntersectionObserver !== 'function') {
    mediaEl.preload = 'metadata';
    return;
  }
  const scrollRoot = typeof document !== 'undefined' ? document.getElementById('messages-scroll') : null;
  if (!mediaPreloadObserver || mediaPreloadRoot !== scrollRoot) {
    mediaPreloadObserver?.disconnect?.();
    mediaPreloadRoot = scrollRoot;
    mediaPreloadObserver = new IntersectionObserver(
      (entries, obs) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target;
          if (el instanceof HTMLMediaElement && el.preload === 'none') {
            el.preload = 'metadata';
            if (el.paused && el.readyState === 0) {
              el.load();
            }
          }
          obs.unobserve(el);
        }
      },
      { root: scrollRoot || null, rootMargin: '280px 0px' },
    );
  }
  mediaPreloadObserver.observe(mediaEl);
}

function extractFileExtension(name) {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot < 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot + 1).toLowerCase();
}

export function classifyInlineMediaKind(file) {
  if (!file || typeof file !== 'object') return 'file';
  if (file.type === 'image') return 'image';
  if (file.type === 'audio') return 'audio';
  if (file.type === 'video') return 'video';

  const mime = String(file.mediaType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const ext = extractFileExtension(file.name);
  const genericMime = !mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream';

  if (
    PLAYABLE_AUDIO_MIMES.has(mime) ||
    (mime === 'application/ogg' && PLAYABLE_AUDIO_EXTS.has(ext)) ||
    ((genericMime || mime.startsWith('audio/')) && PLAYABLE_AUDIO_EXTS.has(ext))
  ) {
    return 'audio';
  }

  if (
    PLAYABLE_VIDEO_MIMES.has(mime) ||
    ((genericMime || mime.startsWith('video/')) && PLAYABLE_VIDEO_EXTS.has(ext))
  ) {
    return 'video';
  }

  return 'file';
}

export function formatMediaSize(sizeInBytes) {
  const bytes = Number(sizeInBytes || 0);
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function isVoiceNoteFile(file) {
  if (!file || file.type !== 'audio') return false;
  const rawName = typeof file.name === 'string' ? file.name.trim() : '';
  if (!rawName) return true;
  return /^(?:voice(?:[-_.]|$)|audio[-_]?message|sprachnachricht|audio\.(?:ogg|oga|opus|m4a|mp4|webm|aac|mp3)$)/i.test(
    rawName,
  );
}

function attachResilientMediaPlayback(mediaEl, mediaUrl, containerEl, fallbackMime) {
  let blobState = 'idle'; // 'idle' | 'fetching' | 'blob-ready' | 'failed'
  let watchdogTimer = 0;
  let errorNoteEl = null;

  const clearWatchdog = () => {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = 0;
    }
  };

  const showErrorNote = (text) => {
    if (!errorNoteEl) {
      errorNoteEl = document.createElement('div');
      errorNoteEl.className = 'bubble-media-error';
      containerEl.appendChild(errorNoteEl);
    }
    errorNoteEl.textContent = text;
  };

  const clearErrorNote = () => {
    if (errorNoteEl) {
      errorNoteEl.remove();
      errorNoteEl = null;
    }
  };

  const tryBlobFallback = async (resumePlay) => {
    if (blobState === 'fetching' || blobState === 'blob-ready') return;
    blobState = 'fetching';
    clearWatchdog();
    const savedRate = mediaEl.playbackRate || 1;
    try {
      const res = await fetch(mediaUrl, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) {
        blobState = 'idle';
        showErrorNote(
          res.status === 404
            ? 'Mediendatei momentan nicht im lokalen Speicher verfügbar.'
            : `Medienabruf fehlgeschlagen (HTTP ${res.status}) — bitte erneut versuchen oder „Speichern“ nutzen.`,
        );
        return;
      }
      const fetchedBlob = await res.blob();
      const effectiveType =
        fetchedBlob.type && fetchedBlob.type !== 'application/octet-stream'
          ? fetchedBlob.type
          : fallbackMime || 'audio/mpeg';
      const typedBlob =
        fetchedBlob.type === effectiveType ? fetchedBlob : new Blob([fetchedBlob], { type: effectiveType });
      const blobUrl = registerMediaBlobUrl(typedBlob);
      clearErrorNote();
      blobState = 'blob-ready';
      mediaEl.preload = 'auto';
      mediaEl.src = blobUrl;
      mediaEl.load();
      mediaEl.playbackRate = savedRate;
      if (resumePlay) {
        await mediaEl.play().catch(() => undefined);
      }
    } catch {
      blobState = 'idle';
      showErrorNote('Medienabruf fehlgeschlagen — bitte Verbindung prüfen oder „Speichern“ nutzen.');
    }
  };

  mediaEl.addEventListener('play', () => {
    clearWatchdog();
    if (blobState === 'blob-ready' || mediaEl.readyState >= 2) return;
    // Watchdog for Windows WebView2: if direct Range stream stalls at 0:00/0:00 for >1.6s without firing error,
    // transparently switch to authenticated fetch() -> in-memory blob: URL and resume playback.
    watchdogTimer = setTimeout(() => {
      watchdogTimer = 0;
      if (!mediaEl.paused && mediaEl.readyState < 2 && mediaEl.currentTime === 0 && blobState === 'idle') {
        void tryBlobFallback(true);
      }
    }, 1600);
  });

  for (const okEv of ['playing', 'canplay', 'loadeddata', 'pause', 'ended']) {
    mediaEl.addEventListener(okEv, () => {
      clearWatchdog();
      if (okEv !== 'pause') clearErrorNote();
    });
  }

  mediaEl.addEventListener('error', () => {
    clearWatchdog();
    if (blobState === 'idle') {
      const wantPlay = !mediaEl.paused;
      void tryBlobFallback(wantPlay);
      return;
    }
    if (blobState === 'blob-ready') {
      blobState = 'failed';
      showErrorNote('Format im Browser nicht direkt abspielbar — über „Speichern“ herunterladen.');
    }
  });
}

export function buildInlineMediaElement(chatId, msg, mediaUrl, onOpenLightbox) {
  const file = msg.file;
  if (!file) return null;
  const downloadUrl = `${mediaUrl}${mediaUrl.includes('?') ? '&' : '?'}download=1`;
  const mediaKind = classifyInlineMediaKind(file);

  if (mediaKind === 'image') {
    const isSticker = file.renderingType === 'sticker';
    const img = document.createElement('img');
    img.className = isSticker ? 'bubble-media-img bubble-sticker-img' : 'bubble-media-img';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = file.name || (isSticker ? 'Sticker' : 'Bild');
    img.src = mediaUrl;
    if (!isSticker && typeof onOpenLightbox === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bubble-media-btn';
      btn.setAttribute('aria-label', `Bild vergrößern: ${file.name || 'Bild'}`);
      btn.appendChild(img);
      btn.addEventListener('click', () => onOpenLightbox(mediaUrl, file.name || 'Bild'));
      return btn;
    }
    return img;
  }

  if (mediaKind === 'audio') {
    const isVoice = isVoiceNoteFile(file);
    const wrap = document.createElement('div');
    wrap.className = isVoice ? 'bubble-audio-wrap' : 'bubble-audio-wrap is-audio-file';

    if (!isVoice && file.name) {
      const titleRow = document.createElement('div');
      titleRow.className = 'bubble-audio-title';
      titleRow.title = file.name;
      setEmojifiedText(titleRow, `🎵 ${file.name}`);
      wrap.appendChild(titleRow);
    }

    const audio = document.createElement('audio');
    audio.className = 'bubble-audio-player';
    audio.controls = true;
    audio.preload = 'none';
    audio.setAttribute('aria-label', isVoice ? 'Sprachnachricht' : file.name || 'Audio-Datei');
    audio.src = mediaUrl;
    observeDeferredMediaPreload(audio);

    const meta = document.createElement('div');
    meta.className = 'bubble-media-meta';
    const sizeStr = formatMediaSize(file.sizeInBytes);
    const label = document.createElement('span');
    label.className = 'bubble-media-info';

    const renderMetaText = (durSeconds) => {
      const durStr = formatDuration(durSeconds);
      if (isVoice) {
        setEmojifiedText(label, durStr ? `🎤 ${durStr} · ${sizeStr}` : `🎤 ${file.name || 'Sprachnachricht'} · ${sizeStr}`);
      } else if (file.name) {
        setEmojifiedText(label, durStr ? `${durStr} · ${sizeStr}` : sizeStr);
      } else {
        setEmojifiedText(label, durStr ? `🎵 ${durStr} · ${sizeStr}` : `🎵 Audio · ${sizeStr}`);
      }
    };
    renderMetaText(file.duration);

    audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        renderMetaText(audio.duration);
      }
    });

    const actions = document.createElement('div');
    actions.className = 'bubble-media-actions';

    let rateIdx = 0;
    const rateBtn = document.createElement('button');
    rateBtn.type = 'button';
    rateBtn.className = 'bubble-audio-rate';
    rateBtn.textContent = '1×';
    rateBtn.title = 'Wiedergabegeschwindigkeit ändern';
    rateBtn.setAttribute('aria-label', '1× Wiedergabegeschwindigkeit');
    rateBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      rateIdx = (rateIdx + 1) % AUDIO_PLAYBACK_RATES.length;
      const nextRate = AUDIO_PLAYBACK_RATES[rateIdx];
      audio.playbackRate = nextRate;
      const rateText = `${nextRate}×`;
      rateBtn.textContent = rateText;
      rateBtn.setAttribute('aria-label', `${rateText} Wiedergabegeschwindigkeit`);
    });

    const dl = document.createElement('a');
    dl.className = 'bubble-media-dl';
    dl.href = downloadUrl;
    dl.download = file.name || 'audio';
    dl.textContent = 'Speichern';
    if (file.name) {
      dl.setAttribute('aria-label', `Speichern: ${file.name}`);
    }
    actions.append(rateBtn, dl);
    meta.append(label, actions);

    wrap.append(audio, meta);
    const ext = extractFileExtension(file.name);
    const fallbackAudioMime =
      file.mediaType && file.mediaType !== 'application/octet-stream'
        ? file.mediaType
        : ext === 'mp3'
          ? 'audio/mpeg'
          : ext === 'm4a'
            ? 'audio/mp4'
            : ext === 'wav'
              ? 'audio/wav'
              : ext === 'flac'
                ? 'audio/flac'
                : 'audio/ogg';
    attachResilientMediaPlayback(audio, mediaUrl, wrap, fallbackAudioMime);
    return wrap;
  }

  if (mediaKind === 'video') {
    const wrap = document.createElement('div');
    wrap.className = 'bubble-video-wrap';

    // explicit integer width/height prevents CLS
    const video = document.createElement('video');
    video.className = 'bubble-video-player';
    video.controls = true;
    video.playsInline = true;
    video.preload = 'none';
    video.width = 480;
    video.height = 270;
    video.setAttribute('aria-label', file.name || 'Video');
    video.src = mediaUrl;
    observeDeferredMediaPreload(video);

    const meta = document.createElement('div');
    meta.className = 'bubble-media-meta';
    const sizeStr = formatMediaSize(file.sizeInBytes);
    const label = document.createElement('span');
    label.className = 'bubble-media-info';
    const renderVideoMeta = (durSeconds) => {
      const durStr = formatDuration(durSeconds);
      const prefix = file.type !== 'video' && file.name ? `🎬 ${file.name}` : '🎬';
      if (durStr) {
        setEmojifiedText(label, prefix === '🎬' ? `🎬 ${durStr} · ${sizeStr}` : `${prefix} · ${durStr} · ${sizeStr}`);
      } else {
        setEmojifiedText(label, `🎬 ${file.name || 'Video'} · ${sizeStr}`);
      }
    };
    renderVideoMeta(file.duration);
    video.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(video.duration) && video.duration > 0) {
        renderVideoMeta(video.duration);
      }
    });

    const dl = document.createElement('a');
    dl.className = 'bubble-media-dl';
    dl.href = downloadUrl;
    dl.download = file.name || 'video';
    dl.textContent = 'Speichern';
    if (file.name) {
      dl.setAttribute('aria-label', `Speichern: ${file.name}`);
    }
    meta.append(label, dl);

    wrap.append(video, meta);
    const ext = extractFileExtension(file.name);
    const fallbackVideoMime =
      file.mediaType && file.mediaType !== 'application/octet-stream'
        ? file.mediaType
        : ext === 'webm'
          ? 'video/webm'
          : 'video/mp4';
    attachResilientMediaPlayback(video, mediaUrl, wrap, fallbackVideoMime);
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

export function buildPollElement(chatId, msg, { apiFetch, onMutated, showToast, confirmAction } = {}) {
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
    const doClosePoll = async () => {
      closeBtn.disabled = true;
      try {
        const res = await apiFetch(
          `/v1/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(msg.id)}/poll-close`,
          { method: 'POST' },
        );
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          const errMsg = err?.error?.message || 'Beenden fehlgeschlagen';
          closeBtn.disabled = false;
          if (confirmAction) return { error: errMsg };
          showToast?.(errMsg);
          return;
        }
        showToast?.('Umfrage beendet');
        await onMutated?.(chatId);
      } catch {
        closeBtn.disabled = false;
        if (confirmAction) return { error: 'Beenden fehlgeschlagen — Verbindung prüfen und erneut versuchen.' };
        showToast?.('Beenden fehlgeschlagen');
      }
    };
    closeBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (typeof confirmAction === 'function') {
        confirmAction({
          title: 'Umfrage beenden',
          desc: 'Die Umfrage wird für alle Teilnehmer endgültig geschlossen. Danach sind keine weiteren Stimmen möglich.',
          okLabel: 'Umfrage beenden',
          onConfirm: doClosePoll,
        });
      } else {
        void doClosePoll();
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
  const errorEl = document.getElementById('poll-create-error');
  const submitBtn = document.getElementById('poll-create-submit');

  installDialogFallback(dialog);

  let choiceValues = ['', ''];

  function setError(msg, invalidField = null) {
    if (questionInput) {
      questionInput.setAttribute('aria-invalid', invalidField === questionInput ? 'true' : 'false');
      if (invalidField === questionInput && errorEl?.id) questionInput.setAttribute('aria-describedby', errorEl.id);
      else questionInput.removeAttribute('aria-describedby');
    }
    if (choicesList) {
      for (const inp of choicesList.querySelectorAll('input')) {
        const isInv = inp === invalidField;
        inp.setAttribute('aria-invalid', isInv ? 'true' : 'false');
        if (isInv && errorEl?.id) inp.setAttribute('aria-describedby', errorEl.id);
        else inp.removeAttribute('aria-describedby');
      }
    }
    if (!errorEl) {
      if (msg) showToast?.(msg);
      return;
    }
    errorEl.textContent = msg || '';
    errorEl.hidden = !msg;
  }

  questionInput?.addEventListener('input', () => {
    if (errorEl && !errorEl.hidden) setError('');
  });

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
      input.setAttribute('aria-label', `Option ${idx + 1}`);
      input.setAttribute('aria-invalid', 'false');
      input.maxLength = 200;
      input.value = val;
      input.required = idx < 2;
      input.addEventListener('input', () => {
        choiceValues[idx] = input.value;
        if (errorEl && !errorEl.hidden) setError('');
      });
      row.appendChild(input);

      if (choiceValues.length > 2) {
        const rem = document.createElement('button');
        rem.type = 'button';
        rem.className = 'icon-btn';
        rem.title = `Option ${idx + 1} entfernen`;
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
    setError('');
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
    if (!description) {
      setError('Bitte gib zuerst eine Frage oder ein Thema ein.', questionInput);
      questionInput?.focus();
      return;
    }
    if (choices.length < 2) {
      const inputs = choicesList ? Array.from(choicesList.querySelectorAll('input')) : [];
      const firstEmpty = inputs.find((inp) => !inp.value.trim()) || inputs[0] || null;
      setError('Bitte mindestens 2 Antwortoptionen ausfüllen.', firstEmpty);
      firstEmpty?.focus();
      return;
    }
    setError('');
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
        setError(err?.error?.message || `Umfrage fehlgeschlagen (${res.status}) — bitte erneut versuchen.`);
        return;
      }
      dialog?.close();
      showToast?.('Umfrage gesendet');
      await onCreated?.(chatId);
    } catch {
      setError('Umfrage konnte nicht gesendet werden — Verbindung prüfen und erneut versuchen.');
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

  let reqGen = 0;

  function syncComboboxAria() {
    if (!composerInput) return;
    if (state.open && state.matches.length > 0 && popoverEl?.id) {
      composerInput.setAttribute('aria-expanded', 'true');
      composerInput.setAttribute('aria-controls', popoverEl.id);
      composerInput.setAttribute('aria-activedescendant', `mention-opt-${state.selectedIndex}`);
    } else if (composerInput.getAttribute('aria-controls') === popoverEl?.id) {
      composerInput.setAttribute('aria-expanded', 'false');
      composerInput.removeAttribute('aria-controls');
      composerInput.removeAttribute('aria-activedescendant');
    }
  }

  function close() {
    reqGen++;
    state.open = false;
    state.matches = [];
    state.start = -1;
    state.end = -1;
    state.selectedIndex = 0;
    if (popoverEl) {
      popoverEl.hidden = true;
      popoverEl.replaceChildren();
    }
    syncComboboxAria();
  }

  function render() {
    if (!popoverEl) return;
    if (!state.open || state.matches.length === 0) {
      popoverEl.hidden = true;
      popoverEl.replaceChildren();
      syncComboboxAria();
      return;
    }
    const frag = document.createDocumentFragment();
    state.matches.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = `mention-opt-${idx}`;
      btn.tabIndex = -1;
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
      btn.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
      });
      btn.addEventListener('click', () => {
        apply(idx);
      });
      frag.appendChild(btn);
    });
    popoverEl.replaceChildren(frag);
    popoverEl.hidden = false;
    syncComboboxAria();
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
    const myGen = ++reqGen;
    const expectedChatId = conv.chatId;
    const expectedVal = composerInput.value;
    const members = await ensureGroupMembers(conv.chatId);
    if (myGen !== reqGen || getActiveConversation?.()?.chatId !== expectedChatId || composerInput.value !== expectedVal) {
      return;
    }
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
    if (ev.isComposing || ev.keyCode === 229) return false;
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
