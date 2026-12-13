// Single source of truth for message preview & placeholder labels in the WebGUI.
// Turns structured backend facts (LastMessageSummary / MessageFileMeta) into
// consistent German UI copy for the sidebar, chat bubbles, quotes, and notifications.
// Pure ES module (no DOM dependencies) so it can be unit-tested directly in Node.

export const DELETED_MESSAGE_LABEL = 'Nachricht gelöscht';
export const STATUS_MESSAGE_FALLBACK = 'Status-Update';
export const NEW_MESSAGE_FALLBACK = 'Neue Nachricht';

/**
 * Format a file/media attachment into a concise German label.
 * @param {{ type?: string, name?: string, renderingType?: string } | null | undefined} file
 * @returns {string}
 */
export function formatFilePreviewLabel(file) {
  if (!file) return '';
  switch (file.type) {
    case 'image':
      return file.renderingType === 'sticker' ? 'Sticker' : '📷 Bild';
    case 'audio':
      return '🎤 Sprachnachricht';
    case 'video':
      return '🎬 Video';
    default:
      return `📎 ${file.name || 'Datei'}`;
  }
}

/**
 * Format a structured LastMessageSummary into UI preview text + semantic flags.
 * @param {{ kind?: string, text?: string, fileType?: string, fileName?: string, renderingType?: string, pollTitle?: string, statusType?: string } | null | undefined} summary
 * @returns {{ text: string, isDeleted: boolean } | null}
 */
export function formatMessageSummary(summary) {
  if (!summary || typeof summary !== 'object' || typeof summary.kind !== 'string') {
    return null;
  }
  switch (summary.kind) {
    case 'text':
      return { text: typeof summary.text === 'string' ? summary.text : '', isDeleted: false };
    case 'deleted':
      return { text: DELETED_MESSAGE_LABEL, isDeleted: true };
    case 'file':
      return {
        text: formatFilePreviewLabel({
          type: summary.fileType,
          name: summary.fileName,
          renderingType: summary.renderingType,
        }),
        isDeleted: false,
      };
    case 'poll':
      return {
        text: summary.pollTitle ? `📊 ${summary.pollTitle}` : '📊 Umfrage',
        isDeleted: false,
      };
    case 'status':
      return { text: STATUS_MESSAGE_FALLBACK, isDeleted: false };
    default:
      return null;
  }
}

/**
 * Derive sidebar preview text and semantic style flags for a ConversationSummary.
 * Prefers structured `conv.lastMessage` over the legacy `conv.lastMessagePreview` string.
 * @param {Record<string, any> | null | undefined} conv
 * @param {{ stripFormatting?: (s: string) => string }} [opts]
 * @returns {{ text: string, isDeleted: boolean, isTyping: boolean }}
 */
export function formatConversationPreview(conv, { stripFormatting } = {}) {
  if (!conv) return { text: '', isDeleted: false, isTyping: false };
  if (conv.isTyping) {
    return { text: 'schreibt…', isDeleted: false, isTyping: true };
  }
  const structured = formatMessageSummary(conv.lastMessage);
  if (structured) {
    const text =
      conv.lastMessage.kind === 'text' && stripFormatting
        ? stripFormatting(structured.text)
        : structured.text;
    return { text, isDeleted: structured.isDeleted, isTyping: false };
  }
  if (typeof conv.lastMessagePreview === 'string' && conv.lastMessagePreview.length > 0) {
    const text = stripFormatting
      ? stripFormatting(conv.lastMessagePreview)
      : conv.lastMessagePreview;
    return { text, isDeleted: false, isTyping: false };
  }
  return {
    text: conv.type === 'group' ? 'Gruppe' : '',
    isDeleted: false,
    isTyping: false,
  };
}

/**
 * Derive notification preview text from a WS message event payload.
 * @param {Record<string, any> | null | undefined} payload
 * @returns {string}
 */
export function formatNotificationPreview(payload) {
  const structured = formatMessageSummary(payload?.lastMessage);
  if (structured && structured.text) return structured.text;
  if (typeof payload?.preview === 'string' && payload.preview.length > 0) {
    return payload.preview;
  }
  return NEW_MESSAGE_FALLBACK;
}
