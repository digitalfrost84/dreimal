// Official Threema inline text formatter & URL linkifier for Dreimal WebGUI.
// Supports Threema's native markup: *bold*, _italic_, ~strikethrough~ (including nested combinations)
// while respecting word boundaries, line breaks, and URL preservation.
// Zero innerHTML — strict CSP + Trusted Types compliant.

const URL_RE = /(https?:\/\/[^\s<>"']+)/g;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const SPACE_RE = /\s/;

const MARKERS = {
  '*': 'bold',
  '_': 'italic',
  '~': 'strike',
};

const TAG_FOR_STYLE = {
  bold: 'strong',
  italic: 'em',
  strike: 's',
};

function isWordChar(ch) {
  return Boolean(ch) && WORD_CHAR_RE.test(ch);
}

function isSpace(ch) {
  return Boolean(ch) && SPACE_RE.test(ch);
}

/**
 * Strip trailing sentence punctuation from a matched URL while keeping balanced parentheses
 * (e.g. Wikipedia links like https://en.wikipedia.org/wiki/The_Odyssey_(2026_film)).
 */
function splitTrailingUrlPunctuation(raw) {
  let url = raw;
  let trailing = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        trailing = last + trailing;
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    if (/[.,;:!?]/.test(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return { url, trailing };
}

function pushText(nodes, value) {
  if (!value) return;
  const prev = nodes[nodes.length - 1];
  if (prev && prev.type === 'text') {
    prev.value += value;
  } else {
    nodes.push({ type: 'text', value });
  }
}

/**
 * Parse a single line (no newlines) for Threema *bold*, _italic_, ~strikethrough~ spans.
 */
function parseInlineLine(line, activeStyles) {
  const nodes = [];
  let buf = '';
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    const style = MARKERS[ch];

    if (style && !activeStyles.has(style)) {
      const prev = i > 0 ? line[i - 1] : '';
      const next = i + 1 < line.length ? line[i + 1] : '';

      // Valid opening delimiter: not preceded by word char or same marker;
      // immediately followed by non-space and not same marker.
      if (!isWordChar(prev) && prev !== ch && next && !isSpace(next) && next !== ch) {
        let closeIdx = -1;
        for (let j = i + 2; j < line.length; j++) {
          if (line[j] !== ch) continue;
          const beforeClose = line[j - 1];
          const afterClose = j + 1 < line.length ? line[j + 1] : '';
          // Valid closing delimiter: not preceded by space or same marker;
          // not followed by word char or same marker.
          if (!isSpace(beforeClose) && beforeClose !== ch && !isWordChar(afterClose) && afterClose !== ch) {
            closeIdx = j;
            break;
          }
        }

        if (closeIdx !== -1) {
          if (buf) {
            pushText(nodes, buf);
            buf = '';
          }
          const inner = line.slice(i + 1, closeIdx);
          const nextActive = new Set(activeStyles);
          nextActive.add(style);
          const children = parseInlineLine(inner, nextActive);
          nodes.push({ type: style, children });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    buf += ch;
    i++;
  }

  if (buf) {
    pushText(nodes, buf);
  }
  return nodes;
}

function parsePlainSegment(segment) {
  if (!segment) return [];
  if (!segment.includes('*') && !segment.includes('_') && !segment.includes('~')) {
    return [{ type: 'text', value: segment }];
  }
  const lines = segment.split('\n');
  const nodes = [];
  const emptyStyles = new Set();
  for (let idx = 0; idx < lines.length; idx++) {
    if (idx > 0) {
      pushText(nodes, '\n');
    }
    const line = lines[idx];
    if (!line) continue;
    for (const node of parseInlineLine(line, emptyStyles)) {
      if (node.type === 'text') {
        pushText(nodes, node.value);
      } else {
        nodes.push(node);
      }
    }
  }
  return nodes;
}

/**
 * Tokenize a Threema message into an AST of text, link, bold, italic, and strike nodes.
 * URLs are matched first so underscores/asterisks/tildes inside URLs are never mangled.
 */
export function tokenizeThreemaText(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const nodes = [];
  URL_RE.lastIndex = 0;
  let lastIdx = 0;
  let match;

  while ((match = URL_RE.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(...parsePlainSegment(text.slice(lastIdx, match.index)));
    }
    const { url: rawUrl, trailing } = splitTrailingUrlPunctuation(match[0]);
    let pushedLink = false;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        nodes.push({ type: 'link', href: parsed.href, text: rawUrl });
        pushedLink = true;
      }
    } catch {
      // fall through to plain text
    }
    if (!pushedLink) {
      nodes.push(...parsePlainSegment(rawUrl));
    }
    if (trailing) {
      nodes.push(...parsePlainSegment(trailing));
    }
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < text.length) {
    nodes.push(...parsePlainSegment(text.slice(lastIdx)));
  }
  return nodes;
}

function flattenNodes(nodes) {
  let out = '';
  for (const node of nodes) {
    if (node.type === 'text') {
      out += node.value;
    } else if (node.type === 'link') {
      out += node.text;
    } else if (Array.isArray(node.children)) {
      out += flattenNodes(node.children);
    }
  }
  return out;
}

/**
 * Strip valid Threema inline formatting delimiters (*bold*, _italic_, ~strike~)
 * for clean single-line chat-list previews without leaking raw asterisks.
 */
export function stripThreemaFormatting(text) {
  if (typeof text !== 'string' || text.length === 0) return '';
  if (!text.includes('*') && !text.includes('_') && !text.includes('~')) return text;
  return flattenNodes(tokenizeThreemaText(text));
}

function renderNodesToDom(parent, nodes, appendPlainText) {
  for (const node of nodes) {
    if (node.type === 'text') {
      appendPlainText(parent, node.value);
    } else if (node.type === 'link') {
      const a = document.createElement('a');
      a.href = node.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = node.text;
      parent.appendChild(a);
    } else {
      const tag = TAG_FOR_STYLE[node.type];
      if (!tag) continue;
      const el = document.createElement(tag);
      renderNodesToDom(el, node.children || [], appendPlainText);
      parent.appendChild(el);
    }
  }
}

/**
 * Append Threema-formatted, linkified, and emojified text directly into `parent`.
 */
export function appendFormattedThreemaText(parent, text, appendPlainText) {
  if (typeof text !== 'string' || text.length === 0) return;
  const nodes = tokenizeThreemaText(text);
  renderNodesToDom(parent, nodes, appendPlainText);
}
