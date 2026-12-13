import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// @ts-expect-error Pure JS browser ESM module verified directly under Node 24
import { DELETED_MESSAGE_LABEL, NEW_MESSAGE_FALLBACK, STATUS_MESSAGE_FALLBACK, formatConversationPreview, formatFilePreviewLabel, formatMessageSummary, formatNotificationPreview } from '../web/message-preview.js';
// @ts-expect-error Pure JS browser ESM module verified directly under Node 24
import { stripThreemaFormatting } from '../web/text-format.js';

describe('WebGUI message-preview single source of truth', () => {
    it('formats deleted lastMessage as German label with isDeleted=true, overriding any legacy English preview', () => {
        const res = formatConversationPreview({
            chatId: 'contact:ZBTCDS26',
            type: 'contact',
            lastMessagePreview: '[Deleted message]',
            lastMessage: { kind: 'deleted' },
        });
        assert.deepEqual(res, {
            text: DELETED_MESSAGE_LABEL,
            isDeleted: true,
            isTyping: false,
        });
        assert.equal(res.text, 'Nachricht gelöscht');
    });

    it('formats media, sticker, poll, status, and formatted text summaries consistently', () => {
        assert.equal(formatFilePreviewLabel({ type: 'image' }), '📷 Bild');
        assert.equal(formatFilePreviewLabel({ type: 'image', renderingType: 'sticker' }), 'Sticker');
        assert.equal(formatFilePreviewLabel({ type: 'audio' }), '🎤 Sprachnachricht');
        assert.equal(formatFilePreviewLabel({ type: 'video' }), '🎬 Video');
        assert.equal(formatFilePreviewLabel({ type: 'file', name: 'plan.pdf' }), '📎 plan.pdf');
        assert.equal(formatFilePreviewLabel({ type: 'file' }), '📎 Datei');

        assert.deepEqual(formatMessageSummary({ kind: 'file', fileType: 'image' }), {
            text: '📷 Bild',
            isDeleted: false,
        });
        assert.deepEqual(formatMessageSummary({ kind: 'poll', pollTitle: 'Wann treffen?' }), {
            text: '📊 Wann treffen?',
            isDeleted: false,
        });
        assert.deepEqual(formatMessageSummary({ kind: 'poll' }), {
            text: '📊 Umfrage',
            isDeleted: false,
        });
        assert.deepEqual(formatMessageSummary({ kind: 'status', statusType: 'group_renamed' }), {
            text: STATUS_MESSAGE_FALLBACK,
            isDeleted: false,
        });

        const textRes = formatConversationPreview(
            {
                type: 'contact',
                lastMessage: { kind: 'text', text: '*Wichtig* und _kursiv_' },
            },
            { stripFormatting: stripThreemaFormatting },
        );
        assert.deepEqual(textRes, {
            text: 'Wichtig und kursiv',
            isDeleted: false,
            isTyping: false,
        });
    });

    it('prioritizes typing state, preserves legacy lastMessagePreview fallback, and formats notifications', () => {
        assert.deepEqual(
            formatConversationPreview({
                type: 'contact',
                isTyping: true,
                lastMessage: { kind: 'deleted' },
            }),
            { text: 'schreibt…', isDeleted: false, isTyping: true },
        );

        assert.deepEqual(
            formatConversationPreview(
                { type: 'contact', lastMessagePreview: '*Hallo*' },
                { stripFormatting: stripThreemaFormatting },
            ),
            { text: 'Hallo', isDeleted: false, isTyping: false },
        );

        assert.deepEqual(formatConversationPreview({ type: 'group' }), {
            text: 'Gruppe',
            isDeleted: false,
            isTyping: false,
        });

        assert.equal(
            formatNotificationPreview({ preview: '[Deleted message]', lastMessage: { kind: 'deleted' } }),
            DELETED_MESSAGE_LABEL,
        );
        assert.equal(
            formatNotificationPreview({ preview: 'Hallo Welt' }),
            'Hallo Welt',
        );
        assert.equal(formatNotificationPreview({}), NEW_MESSAGE_FALLBACK);
    });
});
