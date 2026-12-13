import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// @ts-expect-error Pure JS browser ESM module verified directly under Node 24
import { analyzeEmojiOnly, emojiToTwemojiCodepoint, tokenizeEmojis, twemojiUrl } from '../web/emoji-render.js';
// @ts-expect-error Pure JS browser ESM module verified directly under Node 24
import { EMOJI_SHORTCODES } from '../web/emojis.js';

const twemojiDir = path.dirname(fileURLToPath(import.meta.resolve('@twemoji/svg/package.json')));

function resolveTwemojiFile(cp: string): string | null {
    const direct = path.join(twemojiDir, `${cp}.svg`);
    if (fs.existsSync(direct)) return direct;
    if (cp.includes('-fe0f')) {
        const stripped = cp
            .split('-')
            .filter((part) => part !== 'fe0f')
            .join('-');
        const alt = path.join(twemojiDir, `${stripped}.svg`);
        if (fs.existsSync(alt)) return alt;
    }
    return null;
}

describe('Twemoji renderer & jumbo-emoji detection', () => {
    it('resolves 100% of EMOJI_SHORTCODES to bundled @twemoji/svg files', () => {
        const entries = Object.entries(EMOJI_SHORTCODES as Record<string, string>);
        assert.ok(entries.length >= 1900, `Expected >= 1900 shortcodes, got ${entries.length}`);

        const missing: string[] = [];
        for (const [code, emoji] of entries) {
            const tokens = tokenizeEmojis(emoji) as Array<{ type: string; value: string; codepoint?: string }>;
            assert.equal(tokens.length, 1, `Shortcode :${code}: (${emoji}) must tokenize as 1 token`);
            assert.equal(tokens[0]?.type, 'emoji', `Shortcode :${code}: (${emoji}) must be recognized as emoji`);
            const cp = tokens[0]?.codepoint;
            assert.ok(cp, `Shortcode :${code}: must yield a codepoint`);
            if (!resolveTwemojiFile(cp)) {
                missing.push(`${code}=${cp}`);
            }
        }
        assert.deepEqual(missing, [], `Missing Twemoji SVG files: ${missing.join(', ')}`);
    });

    it('handles ZWJ, skin tones, flags, keycaps, unqualified pictographs, and text selectors accurately', () => {
        assert.equal(emojiToTwemojiCodepoint('😂'), '1f602');
        assert.equal(emojiToTwemojiCodepoint('👾'), '1f47e');
        assert.equal(emojiToTwemojiCodepoint('❤️'), '2764');
        assert.equal(emojiToTwemojiCodepoint('❤'), '2764');
        assert.equal(emojiToTwemojiCodepoint('❤️‍🔥'), '2764-fe0f-200d-1f525');
        assert.equal(emojiToTwemojiCodepoint('1️⃣'), '31-20e3');
        assert.equal(emojiToTwemojiCodepoint('🇩🇪'), '1f1e9-1f1ea');
        assert.equal(emojiToTwemojiCodepoint('👍🏽'), '1f44d-1f3fd');
        assert.equal(twemojiUrl('😂'), '/emoji/twemoji/1f602.svg');

        // Plain digits, punctuation, unqualified ©/®/™, and text-variant selector (\uFE0E) remain plain text
        for (const plain of ['123', '100%', '©', '®', '™', '❤\ufe0e', '☺\ufe0e', 'Hallo Welt']) {
            const toks = tokenizeEmojis(plain) as Array<{ type: string; value: string }>;
            assert.equal(
                toks.some((t) => t.type === 'emoji'),
                false,
                `"${plain}" must stay plain text`,
            );
        }

        // Mixed text splits cleanly without losing characters
        const mixed = tokenizeEmojis('Läuft — ich bin da. 👾') as Array<{ type: string; value: string; codepoint?: string }>;
        assert.deepEqual(mixed, [
            { type: 'text', value: 'Läuft — ich bin da. ' },
            { type: 'emoji', value: '👾', codepoint: '1f47e', url: '/emoji/twemoji/1f47e.svg' },
        ]);
    });

    it('enlarges 1–3 emoji-only messages (ignoring whitespace) and keeps 4+ or mixed text normal', () => {
        assert.deepEqual(analyzeEmojiOnly('😂'), { emojiOnly: true, count: 1 });
        assert.deepEqual(analyzeEmojiOnly('  😂  '), { emojiOnly: true, count: 1 });
        assert.deepEqual(analyzeEmojiOnly('😂🔥'), { emojiOnly: true, count: 2 });
        assert.deepEqual(analyzeEmojiOnly('😂 🔥 👍🏽'), { emojiOnly: true, count: 3 });
        assert.deepEqual(analyzeEmojiOnly('❤️‍🔥'), { emojiOnly: true, count: 1 });

        assert.equal(analyzeEmojiOnly('😂😂😂😂').emojiOnly, false);
        assert.equal(analyzeEmojiOnly('ajhahaha 😂').emojiOnly, false);
        assert.equal(analyzeEmojiOnly('   ').emojiOnly, false);
        assert.equal(analyzeEmojiOnly('').emojiOnly, false);
        assert.equal(analyzeEmojiOnly('©').emojiOnly, false);
    });
});
