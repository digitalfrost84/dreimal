// Twemoji SVG renderer & 1–3 jumbo-emoji detector for Dreimal WebGUI.
// Matches official Threema Web's Twemoji styling using self-hosted SVGs (/emoji/twemoji/*.svg),
// zero innerHTML, strict CSP + Trusted Types compliant, with automatic text fallback on error.

const TEXT_WHEN_UNQUALIFIED = new Set(['\u00a9', '\u00ae', '\u2122']); // ©, ®, ™
const CODEPOINT_RE = /^[0-9a-f]{2,6}(?:-[0-9a-f]{2,6}){0,10}$/;
// Pure ASCII (<= 0x7F) can never contain any Unicode emoji (keycap sequences require U+20E3).
const NON_ASCII_RE = /[^\x00-\x7f]/;

function createEmojiRegex() {
  try {
    // Baseline Widely Available (Chrome 112+, Firefox 116+, Safari 17+):
    // Matches full Unicode RGI emoji sequences (ZWJ, skin tones, flags, keycaps) plus
    // bare Extended_Pictographic characters (e.g. unqualified ❤, ☀, ⚠) unless text-presented (\uFE0E).
    return new RegExp('\\p{RGI_Emoji}|(?![\\u00a9\\u00ae\\u2122])\\p{Extended_Pictographic}(?!\\ufe0e)', 'gv');
  } catch {
    // Fallback for engines without RegExp v-flag.
    return /(?:\p{RI}\p{RI}|(?![\u00a9\u00ae\u2122])\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/gu;
  }
}

const EMOJI_RE = createEmojiRegex();

/**
 * Convert a Unicode emoji sequence to its Twemoji lowercase hex filename stem.
 * Twemoji omits U+FE0F when the sequence contains no ZWJ (U+200D) and keeps it otherwise.
 */
export function emojiToTwemojiCodepoint(emoji) {
  if (typeof emoji !== 'string' || emoji.length === 0) return null;
  const hasZwj = emoji.includes('\u200d');
  const cps = [];
  for (const ch of emoji) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (!hasZwj && cp === 0xfe0f) continue;
    cps.push(cp.toString(16));
  }
  if (cps.length === 0) return null;
  const stem = cps.join('-');
  return CODEPOINT_RE.test(stem) ? stem : null;
}

export function twemojiUrl(emoji) {
  const cp = emojiToTwemojiCodepoint(emoji);
  return cp ? `/emoji/twemoji/${cp}.svg` : null;
}

/**
 * Split arbitrary text into plain-text and Twemoji tokens.
 */
export function tokenizeEmojis(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  if (!NON_ASCII_RE.test(text)) return [{ type: 'text', value: text }];
  const tokens = [];
  EMOJI_RE.lastIndex = 0;
  let lastIdx = 0;
  let match;
  while ((match = EMOJI_RE.exec(text)) !== null) {
    const raw = match[0];
    if (match.index > lastIdx) {
      tokens.push({ type: 'text', value: text.slice(lastIdx, match.index) });
    }
    const forceText = TEXT_WHEN_UNQUALIFIED.has(raw) || raw.endsWith('\ufe0e');
    const codepoint = forceText ? null : emojiToTwemojiCodepoint(raw);
    if (codepoint) {
      tokens.push({
        type: 'emoji',
        value: raw,
        codepoint,
        url: `/emoji/twemoji/${codepoint}.svg`,
      });
    } else {
      tokens.push({ type: 'text', value: raw });
    }
    lastIdx = match.index + raw.length;
  }
  if (lastIdx < text.length) {
    tokens.push({ type: 'text', value: text.slice(lastIdx) });
  }
  return tokens;
}

/**
 * Official Threema Web rule: enlarge messages consisting solely of 1–3 emojis (ignoring whitespace).
 */
export function analyzeEmojiOnly(text, maxEmojis = 3) {
  if (typeof text !== 'string') return { emojiOnly: false, count: 0 };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { emojiOnly: false, count: 0 };
  if (!NON_ASCII_RE.test(trimmed)) return { emojiOnly: false, count: 0 };
  const tokens = tokenizeEmojis(trimmed);
  let count = 0;
  for (const tok of tokens) {
    if (tok.type === 'emoji') {
      count++;
      if (count > maxEmojis) return { emojiOnly: false, count };
    } else if (/\S/.test(tok.value)) {
      return { emojiOnly: false, count: 0 };
    }
  }
  return { emojiOnly: count >= 1 && count <= maxEmojis, count };
}

/**
 * Build a crisp Twemoji <img> element with accessible Unicode alt text (so copy/paste &
 * screen readers preserve the original emoji) and automatic plain-text fallback on error.
 */
export function createEmojiImg(emoji, { large = false } = {}) {
  const url = twemojiUrl(emoji);
  if (!url) {
    return document.createTextNode(emoji);
  }
  const img = document.createElement('img');
  img.className = large ? 'em em-large' : 'em';
  img.src = url;
  img.alt = emoji;
  img.draggable = false;
  img.decoding = 'async';
  img.addEventListener(
    'error',
    () => {
      img.replaceWith(document.createTextNode(emoji));
    },
    { once: true },
  );
  return img;
}

export function appendEmojifiedText(parent, text, { large = false } = {}) {
  if (typeof text !== 'string' || text.length === 0) return;
  if (!NON_ASCII_RE.test(text)) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  const tokens = tokenizeEmojis(text);
  for (const tok of tokens) {
    if (tok.type === 'emoji') {
      parent.appendChild(createEmojiImg(tok.value, { large }));
    } else {
      parent.appendChild(document.createTextNode(tok.value));
    }
  }
}

export function setEmojifiedText(el, text, { large = false } = {}) {
  if (typeof text !== 'string' || text.length === 0) {
    el.textContent = '';
    return;
  }
  if (!NON_ASCII_RE.test(text)) {
    el.textContent = text;
    return;
  }
  const frag = document.createDocumentFragment();
  appendEmojifiedText(frag, text, { large });
  el.replaceChildren(frag);
}

/**
 * Extract plain Unicode text from an element that may contain Twemoji <img class="em"> nodes.
 */
export function readEmojifiedText(el) {
  if (!el) return '';
  let out = '';
  for (const node of el.childNodes) {
    if (node.nodeType === 3) {
      out += node.nodeValue || '';
    } else if (node.nodeType === 1) {
      if (node.tagName === 'IMG' && node.classList.contains('em')) {
        out += node.getAttribute('alt') || '';
      } else {
        out += readEmojifiedText(node);
      }
    }
  }
  return out;
}
