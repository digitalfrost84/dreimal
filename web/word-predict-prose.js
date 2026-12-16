/**
 * Prose gating for Threema WebGUI inline word-completion ghost text.
 * Adapted from `can1357/oh-my-pi` (`markdown-prose.ts`, `prose-gate.ts`, MIT License)
 * to match the WASM n-gram engine's Rust `prose.rs` gates identically.
 */

const TAG_NAME = /[A-Za-z][A-Za-z0-9-]*/y;
const CODEISH_CHARACTERS = '\\/@_=:{}[]<>$';
const CAMEL_CASE = /\p{Ll}\p{Lu}/u;
const WORD_SUFFIX = /[\p{L}\p{M}']+$/u;
const WORD_CONTINUES = /^[\p{L}\p{M}']/u;

const MAX_PROSE_BUFFER_LENGTH = 20_000;
const MAX_PROSE_LINE_LENGTH = 1_000;
export const WORD_COMPLETION_BEFORE_LIMIT = 2_000;

function openingFence(line) {
  let indent = 0;
  while (indent < line.length && indent < 4 && line[indent] === ' ') indent += 1;
  if (indent > 3) return null;
  const ch = line[indent];
  if (ch !== '`' && ch !== '~') return null;
  let end = indent;
  while (end < line.length && line[end] === ch) end += 1;
  const len = end - indent;
  if (len < 3) return null;
  if (ch === '`' && line.slice(end).includes('`')) return null;
  return { char: ch, len };
}

function closesFence(line, fenceChar, fenceLen) {
  let indent = 0;
  while (indent < line.length && indent < 4 && line[indent] === ' ') indent += 1;
  if (indent > 3 || line[indent] !== fenceChar) return false;
  let end = indent;
  while (end < line.length && line[end] === fenceChar) end += 1;
  if (end - indent < fenceLen) return false;
  return line.slice(end).trim().length === 0;
}

function backtickRunEnd(text, i, n) {
  let j = i;
  while (j < n && text[j] === '`') j += 1;
  return j;
}

function findBacktickClose(text, from, n, runLen, masked) {
  let k = from;
  while (k < n) {
    if (masked[k]) {
      k += 1;
      continue;
    }
    if (text[k] === '`') {
      const e = backtickRunEnd(text, k, n);
      if (e - k === runLen) return e;
      k = e;
      continue;
    }
    k += 1;
  }
  return -1;
}

function findTagEnd(text, j, n) {
  let quote = '';
  for (let k = j; k < n; k += 1) {
    const ch = text[k];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '>') return k;
    if (ch === '<') return -1;
  }
  return -1;
}

function findMatchingClose(text, start, n, name, masked) {
  const lname = name.toLowerCase();
  let depth = 1;
  let k = start;
  while (k < n) {
    if (masked[k] || text[k] !== '<') {
      k += 1;
      continue;
    }
    let m = k + 1;
    let isClose = false;
    if (text[m] === '/') {
      isClose = true;
      m += 1;
    }
    TAG_NAME.lastIndex = m;
    const nm = TAG_NAME.exec(text);
    if (!nm) {
      k += 1;
      continue;
    }
    const gt = findTagEnd(text, TAG_NAME.lastIndex, n);
    if (gt < 0) {
      k += 1;
      continue;
    }
    if (nm[0].toLowerCase() === lname) {
      if (isClose) {
        depth -= 1;
        if (depth === 0) return gt + 1;
      } else if (text[gt - 1] !== '/') {
        depth += 1;
      }
    }
    k = gt + 1;
  }
  return -1;
}

function maskTagAt(text, i, n, masked) {
  if (text.startsWith('<!--', i)) {
    const end = text.indexOf('-->', i + 4);
    const stop = end < 0 ? n : end + 3;
    for (let p = i; p < stop; p += 1) masked[p] = 1;
    return stop;
  }
  let j = i + 1;
  let closing = false;
  if (text[j] === '/') {
    closing = true;
    j += 1;
  }
  TAG_NAME.lastIndex = j;
  const nm = TAG_NAME.exec(text);
  if (!nm) return i;
  const gt = findTagEnd(text, TAG_NAME.lastIndex, n);
  if (gt < 0) return i;
  const tagEnd = gt + 1;
  const selfClosing = text[gt - 1] === '/';
  for (let p = i; p < tagEnd; p += 1) masked[p] = 1;
  if (closing || selfClosing) return tagEnd;
  const close = findMatchingClose(text, tagEnd, n, nm[0], masked);
  if (close < 0) return tagEnd;
  for (let p = tagEnd; p < close; p += 1) masked[p] = 1;
  return close;
}

export function maskNonProse(text) {
  if (!text.includes('`') && !text.includes('<') && !text.includes('~~~')) {
    return text;
  }
  const n = text.length;
  const masked = new Uint8Array(n);

  let fenceChar = '';
  let fenceLen = 0;
  let lineStart = 0;
  while (lineStart <= n) {
    let nl = text.indexOf('\n', lineStart);
    if (nl < 0) nl = n;
    const line = text.slice(lineStart, nl);
    if (fenceChar) {
      for (let p = lineStart; p < nl; p += 1) masked[p] = 1;
      if (closesFence(line, fenceChar, fenceLen)) {
        fenceChar = '';
        fenceLen = 0;
      }
    } else {
      const fence = openingFence(line);
      if (fence) {
        fenceChar = fence.char;
        fenceLen = fence.len;
        for (let p = lineStart; p < nl; p += 1) masked[p] = 1;
      }
    }
    if (nl === n) break;
    lineStart = nl + 1;
  }

  let i = 0;
  while (i < n) {
    if (masked[i]) {
      i += 1;
      continue;
    }
    const c = text[i];
    if (c === '`') {
      const runEnd = backtickRunEnd(text, i, n);
      const close = findBacktickClose(text, runEnd, n, runEnd - i, masked);
      if (close >= 0) {
        for (let p = i; p < close; p += 1) masked[p] = 1;
        i = close;
      } else {
        i = runEnd;
      }
      continue;
    }
    if (c === '<') {
      const end = maskTagAt(text, i, n, masked);
      i = end > i ? end : i + 1;
      continue;
    }
    i += 1;
  }

  const chars = text.split('');
  for (let p = 0; p < n; p += 1) {
    if (masked[p] && chars[p] !== '\n') chars[p] = ' ';
  }
  return chars.join('');
}

function tokenAt(line, start, end) {
  let tokenStart = start;
  while (tokenStart > 0 && !/\s/u.test(line[tokenStart - 1] ?? '')) tokenStart -= 1;
  let tokenEnd = end;
  while (tokenEnd < line.length && !/\s/u.test(line[tokenEnd] ?? '')) tokenEnd += 1;
  return line.slice(tokenStart, tokenEnd);
}

export function isProseWord(line, maskedLine, start, end) {
  if (start < 0 || end <= start || end > line.length) return false;
  if (maskedLine.slice(start, end).trim().length === 0) return false;
  const token = tokenAt(line, start, end);
  for (const ch of token) {
    if (CODEISH_CHARACTERS.includes(ch)) return false;
  }
  if (CAMEL_CASE.test(token) || /\d/u.test(token)) return false;
  const trimmed = line.trimStart();
  return !trimmed.startsWith('/') && !trimmed.startsWith('->') && !trimmed.startsWith('=>');
}

function cappedBefore(text, wordStart) {
  if (wordStart <= WORD_COMPLETION_BEFORE_LIMIT) return text.slice(0, wordStart);
  let cut = wordStart - WORD_COMPLETION_BEFORE_LIMIT;
  const unit = text.charCodeAt(cut);
  if (unit >= 0xdc00 && unit <= 0xdfff) cut += 1;
  return text.slice(cut, wordStart);
}

export class ProseMaskCache {
  #text = '';
  #mask = '';

  mask(text) {
    if (this.#text !== text) {
      this.#text = text;
      this.#mask = maskNonProse(text);
    }
    return this.#mask;
  }
}

export function extractWordCompletionQuery(text, caret, cache = new ProseMaskCache()) {
  if (!text || caret <= 0 || caret > text.length || text.length > MAX_PROSE_BUFFER_LENGTH) {
    return null;
  }
  const lineStart = text.lastIndexOf('\n', caret - 1) + 1;
  const nextNl = text.indexOf('\n', caret);
  const lineEnd = nextNl < 0 ? text.length : nextNl;
  if (lineEnd - lineStart > MAX_PROSE_LINE_LENGTH) return null;

  const line = text.slice(lineStart, lineEnd);
  const col = caret - lineStart;
  if (WORD_CONTINUES.test(line.slice(col))) return null;

  const match = WORD_SUFFIX.exec(line.slice(0, col));
  if (!match) {
    // Trailing single space immediately after a prose word (optionally followed by punctuation) -> allow next-word lookup.
    if (col >= 3 && line[col - 1] === ' ' && /[\p{L}\p{M}.,!?;:]$/u.test(line.slice(0, col - 1))) {
      const beforeSpace = line.slice(0, col - 1).replace(/[.,!?;:]+$/u, '');
      const prevMatch = WORD_SUFFIX.exec(beforeSpace);
      if (prevMatch) {
        const prevEnd = beforeSpace.length;
        const prevStart = prevEnd - prevMatch[0].length;
        const maskedLine = maskNonProse(line);
        if (isProseWord(line, maskedLine, prevStart, prevEnd)) {
          const fullMask = cache.mask(text);
          if (fullMask.slice(lineStart + prevStart, lineStart + prevEnd).trim().length > 0) {
            return {
              before: cappedBefore(text, caret),
              prefix: '',
              wordStart: caret,
              caret,
            };
          }
        }
      }
    }
    return null;
  }

  const prefix = match[0];
  if (!/[\p{L}\p{M}]/u.test(prefix)) return null;

  const localStart = col - prefix.length;
  const maskedLine = maskNonProse(line);
  if (!isProseWord(line, maskedLine, localStart, col)) return null;

  const fullMask = cache.mask(text);
  const wordStart = lineStart + localStart;
  if (fullMask.slice(wordStart, caret).trim().length === 0) return null;

  return {
    before: cappedBefore(text, wordStart),
    prefix,
    wordStart,
    caret,
  };
}
