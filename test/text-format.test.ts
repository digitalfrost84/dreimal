import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// @ts-expect-error Pure JS browser ESM module verified directly under Node 24
import { stripThreemaFormatting, tokenizeThreemaText } from '../web/text-format.js';

describe('Threema WebGUI inline text formatting', () => {
    it('renders *bold*, _italic_, ~strikethrough~, and nested combinations', () => {
        assert.deepEqual(tokenizeThreemaText('*The Odyssey (2026)* ist angelegt.'), [
            { type: 'bold', children: [{ type: 'text', value: 'The Odyssey (2026)' }] },
            { type: 'text', value: ' ist angelegt.' },
        ]);

        assert.deepEqual(tokenizeThreemaText('Ein _kursiver_ und ~durchgestrichener~ Text.'), [
            { type: 'text', value: 'Ein ' },
            { type: 'italic', children: [{ type: 'text', value: 'kursiver' }] },
            { type: 'text', value: ' und ' },
            { type: 'strike', children: [{ type: 'text', value: 'durchgestrichener' }] },
            { type: 'text', value: ' Text.' },
        ]);

        assert.deepEqual(tokenizeThreemaText('*_fett und kursiv_* und *~fett durch~*'), [
            {
                type: 'bold',
                children: [{ type: 'italic', children: [{ type: 'text', value: 'fett und kursiv' }] }],
            },
            { type: 'text', value: ' und ' },
            {
                type: 'bold',
                children: [{ type: 'strike', children: [{ type: 'text', value: 'fett durch' }] }],
            },
        ]);
    });

    it('never mangles filenames, math, approximate tildes (~26 GB), or URLs with underscores', () => {
        const samples = [
            'The_Odyssey_2026_BluRay.mkv',
            '2 * 3 * 4 = 24',
            '~26 GB (~114 GB frei)',
            'foo*bar*baz',
            'unclosed *bold stays literal',
            'spanning\n*across\nlines* stays literal',
        ];
        for (const s of samples) {
            const nodes = tokenizeThreemaText(s);
            assert.equal(
                nodes.every((n: { type: string }) => n.type === 'text'),
                true,
                `Expected plain text for: ${JSON.stringify(s)}, got ${JSON.stringify(nodes)}`,
            );
            assert.equal(stripThreemaFormatting(s), s);
        }

        const withUrl = tokenizeThreemaText(
            '*Wiki*: https://en.wikipedia.org/wiki/The_Odyssey_(2026_film) (siehe _Details_)',
        );
        assert.deepEqual(withUrl, [
            { type: 'bold', children: [{ type: 'text', value: 'Wiki' }] },
            { type: 'text', value: ': ' },
            {
                type: 'link',
                href: 'https://en.wikipedia.org/wiki/The_Odyssey_(2026_film)',
                text: 'https://en.wikipedia.org/wiki/The_Odyssey_(2026_film)',
            },
            { type: 'text', value: ' (siehe ' },
            { type: 'italic', children: [{ type: 'text', value: 'Details' }] },
            { type: 'text', value: ')' },
        ]);
    });

    it('strips Threema formatting delimiters cleanly for sidebar previews', () => {
        assert.equal(
            stripThreemaFormatting('*The Odyssey (2026)* ist jetzt in Radarr angelegt — *noch keinen Download*'),
            'The Odyssey (2026) ist jetzt in Radarr angelegt — noch keinen Download',
        );
        assert.equal(
            stripThreemaFormatting('*_Wichtig_* und ~alt~ mit ~26 GB'),
            'Wichtig und alt mit ~26 GB',
        );
    });
});
