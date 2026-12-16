// Pure Web Share Target payload parser & draft merger (zero DOM dependencies).
// Handles inconsistent Android ACTION_SEND query layouts where apps place URLs in `url`,
// inside `text`, or duplicate `title` inside `text`.

export const SHARE_STORAGE_KEY = 'dreimal.pendingShare.v1';
export const MAX_SHARE_TEXT_LENGTH = 16000;
const MAX_PREVIEW_LENGTH = 160;

function sanitizeField(value, maxLen = MAX_SHARE_TEXT_LENGTH) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function isShareTargetPath(pathname) {
  return pathname === '/share' || pathname === '/share/';
}

/**
 * Parse Web Share Target GET query params (`title`, `text`, `url`) into a normalized,
 * deduplicated message payload suitable for inserting into the chat composer.
 * @param {URLSearchParams | string} search
 * @returns {{ title: string, text: string, url: string, composedText: string, preview: string } | null}
 */
export function parseShareTargetParams(search) {
  const params = search instanceof URLSearchParams ? search : new URLSearchParams(String(search || ''));
  const title = sanitizeField(params.get('title'));
  const text = sanitizeField(params.get('text'));
  const url = sanitizeField(params.get('url'));

  if (!title && !text && !url) {
    return null;
  }

  const parts = [];
  const hasTextContaining = (needle) => Boolean(needle && text && text.includes(needle));

  if (title && title !== url && !hasTextContaining(title)) {
    parts.push(title);
  }
  if (text) {
    parts.push(text);
  }
  if (url && !hasTextContaining(url)) {
    parts.push(url);
  }

  const composedRaw = parts.join('\n').trim();
  if (!composedRaw) {
    return null;
  }
  const composedText =
    composedRaw.length > MAX_SHARE_TEXT_LENGTH
      ? composedRaw.slice(0, MAX_SHARE_TEXT_LENGTH)
      : composedRaw;

  const flatPreview = composedText.replace(/\s+/g, ' ').trim();
  const preview =
    flatPreview.length > MAX_PREVIEW_LENGTH
      ? `${flatPreview.slice(0, MAX_PREVIEW_LENGTH - 1)}…`
      : flatPreview;

  return {
    title,
    text,
    url,
    composedText,
    preview,
  };
}

/**
 * Extract an incoming Web Share Target payload from a Location-like object when on `/share`.
 * @param {{ pathname?: string, search?: string } | null | undefined} loc
 */
export function extractIncomingShareFromLocation(loc) {
  if (!loc || !isShareTargetPath(loc.pathname || '')) {
    return null;
  }
  return parseShareTargetParams(loc.search || '');
}

/**
 * Merge shared text into an existing per-chat composer draft without clobbering it.
 * @param {string} existingDraft
 * @param {string} sharedText
 */
export function mergeSharedTextIntoDraft(existingDraft, sharedText) {
  const incoming = typeof sharedText === 'string' ? sharedText.trim() : '';
  if (!incoming) return typeof existingDraft === 'string' ? existingDraft : '';
  const current = typeof existingDraft === 'string' ? existingDraft : '';
  if (!current.trim()) return incoming;
  const sep = current.endsWith('\n') ? '' : '\n';
  return `${current}${sep}${incoming}`;
}
