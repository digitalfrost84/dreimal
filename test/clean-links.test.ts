import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// @ts-expect-error Pure JS browser ESM module verified directly under Node 24
import { cleanLinksInText, cleanUrl } from '../web/clean-links.js';
import { CoreMetaStore } from '../src/meta-store.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('Clean links on paste (Brave ruleset + Amazon path cleanup)', () => {
    it('strips YouTube tracking params while preserving video id, timestamp, and playlist', () => {
        const short = cleanUrl('https://youtu.be/dQw4w9WgXcQ?si=AbCdEf123456&t=42');
        assert.equal(short.changed, true);
        assert.equal(short.url, 'https://youtu.be/dQw4w9WgXcQ?t=42');

        const watch = cleanUrl(
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=2&si=abc&pp=ygUEdGVzdA%3D%3D&feature=shared',
        );
        assert.equal(watch.changed, true);
        assert.equal(watch.url, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&index=2');

        const shorts = cleanUrl('https://www.youtube.com/shorts/abc123XYZ?feature=share&si=trackme');
        assert.equal(shorts.changed, true);
        assert.equal(shorts.url, 'https://www.youtube.com/shorts/abc123XYZ');
    });

    it('cleans Amazon product URLs (query params + SEO slug + /ref= path)', () => {
        const de = cleanUrl(
            'https://www.amazon.de/Sony-WH-1000XM5-Kabellose-Bluetooth-Kopfh%C3%B6rer/dp/B09Y2MYL5C/ref=sr_1_3?__mk_de_DE=%C3%85M%C3%85%C5%BD%C3%95%C3%91&crid=12345&dib=eyJ2IjoiMSJ9&dib_tag=se&keywords=sony&qid=1700000000&sprefix=sony%2Caps%2C100&sr=8-3&tag=aff-21',
        );
        assert.equal(de.changed, true);
        assert.equal(de.url, 'https://www.amazon.de/dp/B09Y2MYL5C');

        const gp = cleanUrl('https://www.amazon.com/gp/product/b09y2myl5c/ref=ppx_yo_dt_b_asin_title_o00_s00?ie=UTF8&tag=foo');
        assert.equal(gp.changed, true);
        assert.equal(gp.url, 'https://www.amazon.com/dp/B09Y2MYL5C');

        const search = cleanUrl('https://www.amazon.de/s/ref=nb_sb_noss?k=mechanical+keyboard&crid=999&sprefix=mech');
        assert.equal(search.changed, true);
        assert.equal(search.url, 'https://www.amazon.de/s?k=mechanical+keyboard');
    });

    it('strips global UTM and click-ID tracking parameters while keeping functional params', () => {
        const res = cleanUrl(
            'https://example.com/article?id=42&utm_source=newsletter&utm_medium=email&utm_campaign=launch&fbclid=IwAR123&gclid=Cj0KCQ&msclkid=abc&mc_eid=def#section-2',
        );
        assert.equal(res.changed, true);
        assert.equal(res.url, 'https://example.com/article?id=42#section-2');

        const bare = cleanUrl('https://example.com?utm_source=x&fbclid=123');
        assert.equal(bare.changed, true);
        assert.equal(bare.url, 'https://example.com');
    });

    it('respects Brave exclude patterns and leaves unaffected URLs verbatim', () => {
        const exempted = cleanUrl(
            'https://dev-pages.bravesoftware.com/clean-urls/exempted/page?brave_testing1=foo&brave_testing2=bar',
        );
        assert.equal(exempted.changed, false);
        assert.equal(
            exempted.url,
            'https://dev-pages.bravesoftware.com/clean-urls/exempted/page?brave_testing1=foo&brave_testing2=bar',
        );

        const clean = cleanUrl('https://de.wikipedia.org/wiki/Threema_(Messenger)?oldid=12345');
        assert.equal(clean.changed, false);
        assert.equal(clean.url, 'https://de.wikipedia.org/wiki/Threema_(Messenger)?oldid=12345');

        const nonHttp = cleanUrl('mailto:test@example.com?utm_source=foo');
        assert.equal(nonHttp.changed, false);
        assert.equal(nonHttp.url, 'mailto:test@example.com?utm_source=foo');
    });

    it('cleans multiple URLs inside pasted prose without eating trailing punctuation or balanced parens', () => {
        const input =
            'Guck mal (https://youtu.be/abc123?si=xyz&t=10) und https://www.amazon.de/Foo/dp/B09Y2MYL5C/ref=sr_1_1?tag=test. Auch nett: https://de.wikipedia.org/wiki/Foo_(Bar)?utm_source=x!';
        const out = cleanLinksInText(input);
        assert.equal(out.changed, true);
        assert.equal(out.cleanedCount, 3);
        assert.equal(
            out.text,
            'Guck mal (https://youtu.be/abc123?t=10) und https://www.amazon.de/dp/B09Y2MYL5C. Auch nett: https://de.wikipedia.org/wiki/Foo_(Bar)!',
        );
    });

    it('defaults cleanLinksOnPaste to true in MetaStore and persists toggles with ui.prefs.updated events', () => {
        const store = new CoreMetaStore(':memory:');
        try {
            const initial = store.getUiPrefs();
            assert.equal(initial.cleanLinksOnPaste, true);

            const { prefs, event } = store.updateUiPrefs({ cleanLinksOnPaste: false });
            assert.equal(prefs.cleanLinksOnPaste, false);
            assert.equal(event.type, 'ui.prefs.updated');
            assert.equal(event.payload.cleanLinksOnPaste, false);
            assert.equal(store.getUiPrefs().cleanLinksOnPaste, false);

            const restored = store.updateUiPrefs({ cleanLinksOnPaste: true });
            assert.equal(restored.prefs.cleanLinksOnPaste, true);
        } finally {
            store.close();
        }
    });

    it('wires clean-links setting and PWA shell assets across index.html and sw.js', () => {
        const mainHtml = fs.readFileSync(path.join(REPO_ROOT, 'web/index.html'), 'utf8');
        const sw = fs.readFileSync(path.join(REPO_ROOT, 'web/sw.js'), 'utf8');

        assert.match(mainHtml, /id="clean-links-segmented"/);
        assert.match(sw, /'\/clean-links\.js'/);
        assert.match(sw, /'\/clean-urls-rules\.js'/);
    });
});
