import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AuthEngine } from '../src/auth.ts';
import {
    decodeHtmlBytes,
    decodeHtmlEntities,
    extractHtmlMeta,
    extractTimedTextExcerpt,
    extractXPostTarget,
    extractYouTubeTarget,
    extractYouTubeWatchUrl,
    findChapterAtTimestamp,
    formatLinkPreviewText,
    formatTimestampHms,
    isBlockedHostname,
    isBlockedIpAddress,
    LinkPreviewService,
    parseYouTubeChapters,
    parseYouTubeTimestampSeconds,
    truncateText,
    validatePreviewTargetUrl,
} from '../src/link-preview.ts';
import { CoreMetaStore, sha256Hex } from '../src/meta-store.ts';
import type { ThreemaRuntime } from '../src/runtime-types.ts';
import { ThreemaCoreServer } from '../src/server.ts';
// @ts-expect-error pure browser ESM module tested directly in Node
import { LinkPreviewClient, isValidLinkPreviewPayload, normalizeLinkPreviewUrl } from '../web/link-preview-client.js';

describe('LinkPreview SSRF & URL validation', () => {
    it('blocks private, loopback, link-local, Tailscale, and mapped IPs while allowing public IPs', () => {
        const blockedIps = [
            '0.0.0.0',
            '10.0.0.1',
            '100.64.0.1',
            '100.64.0.42', // Tailscale CGNAT
            '127.0.0.1',
            '169.254.169.254', // Cloud metadata
            '172.16.5.4',
            '192.168.0.1',
            '192.168.1.10',
            '224.0.0.1',
            '255.255.255.255',
            '::',
            '::1',
            '::ffff:127.0.0.1',
            '::ffff:192.168.1.20',
            '::ffff:100.64.0.42',
            '64:ff9b::127.0.0.1',
            '64:ff9b::192.168.0.1',
            'fc00::1',
            'fd7a:115c:a1e0::1', // Tailscale IPv6 ULA
            'fe80::1',
            'ff02::1',
            '2001:db8::1',
            '2002:c0a8:0001::1',
        ];
        for (const ip of blockedIps) {
            assert.equal(isBlockedIpAddress(ip), true, `Expected IP ${ip} to be blocked`);
        }

        const publicIps = [
            '1.1.1.1',
            '8.8.8.8',
            '93.184.216.34',
            '142.250.185.206',
            '2606:4700:4700::1111',
            '2a00:1450:4001:828::200e',
        ];
        for (const ip of publicIps) {
            assert.equal(isBlockedIpAddress(ip), false, `Expected public IP ${ip} to be allowed`);
        }
    });

    it('blocks internal hostnames, non-http schemes, and credentialed URLs', () => {
        const blockedHosts = [
            'localhost',
            'sub.localhost',
            'host.tail00000.ts.net',
            'git.internal.domain',
            'router.local',
            'service.internal',
            'intranet',
        ];
        for (const host of blockedHosts) {
            assert.equal(isBlockedHostname(host), true, `Expected hostname ${host} to be blocked`);
        }

        assert.equal(validatePreviewTargetUrl('file:///etc/passwd'), null);
        assert.equal(validatePreviewTargetUrl('javascript:alert(1)'), null);
        assert.equal(validatePreviewTargetUrl('http://user:pass@example.com/'), null);
        assert.equal(validatePreviewTargetUrl('http://127.0.0.1:18820/v1/health'), null);
        assert.equal(validatePreviewTargetUrl('https://host.tail00000.ts.net:18820/'), null);
        assert.equal(validatePreviewTargetUrl('http://192.168.0.1/'), null);
        assert.equal(validatePreviewTargetUrl('http://[::1]:8080/'), null);

        const ok = validatePreviewTargetUrl('https://www.heise.de/news/test.html#section');
        assert.ok(ok);
        assert.equal(ok.href, 'https://www.heise.de/news/test.html');
    });

    it('blocks DNS rebinding to private IP and redirects to internal hosts', async () => {
        let fetchCalls = 0;
        const privateDnsService = new LinkPreviewService({
            resolveAddresses: async () => [{ address: '192.168.0.1', family: 4 }],
            customFetch: async () => {
                fetchCalls++;
                return { status: 200, headers: { 'content-type': 'text/html' }, body: new Uint8Array(0) };
            },
        });
        assert.equal(await privateDnsService.fetchPreview('https://evil.example.com/test'), null);
        assert.equal(fetchCalls, 0);

        const redirectToLocalService = new LinkPreviewService({
            resolveAddresses: async (host) =>
                host === 'short.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [],
            customFetch: async (url) => {
                fetchCalls++;
                if (url.hostname === 'short.example.com') {
                    return {
                        status: 302,
                        headers: { location: 'http://127.0.0.1:18820/v1/health' },
                        body: new Uint8Array(0),
                    };
                }
                throw new Error('Should never follow redirect to loopback');
            },
        });
        assert.equal(await redirectToLocalService.fetchPreview('https://short.example.com/abc'), null);
        assert.equal(fetchCalls, 1);
    });
});

describe('LinkPreview extractors & formatting', () => {
    it('normalizes YouTube and X URLs accurately', () => {
        assert.equal(
            extractYouTubeWatchUrl(new URL('https://youtu.be/dQw4w9WgXcQ?t=42')),
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        );
        assert.equal(
            extractYouTubeWatchUrl(new URL('https://www.youtube.com/shorts/abcDEF12345')),
            'https://www.youtube.com/watch?v=abcDEF12345',
        );
        assert.equal(
            extractYouTubeWatchUrl(new URL('https://m.youtube.com/watch?v=dQw4w9WgXcQ&si=xyz')),
            'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        );
        assert.equal(extractYouTubeWatchUrl(new URL('https://www.youtube.com/@RickAstleyYT')), null);

        assert.deepEqual(extractXPostTarget(new URL('https://x.com/jack/status/20?s=20')), {
            user: 'jack',
            statusId: '20',
            canonicalUrl: 'https://x.com/jack/status/20',
        });
        assert.deepEqual(extractXPostTarget(new URL('https://mobile.twitter.com/OpenAI/status/1234567890')), {
            user: 'OpenAI',
            statusId: '1234567890',
            canonicalUrl: 'https://x.com/OpenAI/status/1234567890',
        });
    });

    it('extracts OpenGraph/HTML metadata, handles entities, reversed attributes, and charset', () => {
        const html = `<!doctype html>
        <html><head>
          <meta charset="utf-8">
          <title>Fallback Title</title>
          <script>var x = '<meta property="og:title" content="Poison">';</script>
          <meta content="OpenClaw &amp; Threema &mdash; *Neu* im Test" property="og:title">
          <meta name="description" content="Eine kompakte Beschreibung mit &Uuml;mlauten &#x2013; komplett ohne LLM.">
          <meta property="og:site_name" content="heise online">
        </head><body><h1>Ignored</h1></body></html>`;

        const meta = extractHtmlMeta(html);
        assert.equal(meta.title, 'OpenClaw & Threema — *Neu* im Test');
        assert.equal(meta.description, 'Eine kompakte Beschreibung mit Ümlauten – komplett ohne LLM.');
        assert.equal(meta.siteName, 'heise online');

        const formatted = formatLinkPreviewText({
            kind: 'web',
            title: meta.title!,
            siteName: meta.siteName,
            description: meta.description,
        });
        // Asterisks inside title are sanitized so Threema *bold* stays balanced
        assert.equal(
            formatted,
            '*OpenClaw & Threema — ·Neu· im Test* (heise online)\nEine kompakte Beschreibung mit Ümlauten – komplett ohne LLM.',
        );

        // ISO-8859-1 decoding
        const latin1Bytes = Buffer.from('<meta charset="iso-8859-1"><title>Gr\xfc\xdfe</title>', 'latin1');
        assert.equal(extractHtmlMeta(decodeHtmlBytes(latin1Bytes)).title, 'Grüße');
        assert.equal(decodeHtmlEntities('A &amp; B &#x1F680;'), 'A & B 🚀');
        assert.equal(
            truncateText('Erster Satz ist genau richtig. Zweiter Satz ist viel zu lang für das kleine Limit.', 45),
            'Erster Satz ist genau richtig.',
        );
    });

    it('fetches YouTube oEmbed, X oEmbed + fxtwitter fallback, and generic HTML via service', async () => {
        const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];
        let fetchCount = 0;

        const svc = new LinkPreviewService({
            resolveAddresses: publicDns,
            customFetch: async (url) => {
                fetchCount++;
                if (url.hostname === 'www.youtube.com' && url.pathname === '/oembed') {
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(
                            JSON.stringify({
                                title: 'Rick Astley - Never Gonna Give You Up',
                                author_name: 'Rick Astley',
                            }),
                        ),
                    };
                }
                if (url.hostname === 'publish.twitter.com' && url.searchParams.get('url')?.includes('/jack/status/20')) {
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(
                            JSON.stringify({
                                author_name: 'Jack Dorsey',
                                author_url: 'https://twitter.com/jack',
                                html: '<blockquote><p>just setting up my twttr <a href="https://t.co/abc">pic.twitter.com/xyz</a></p></blockquote>',
                            }),
                        ),
                    };
                }
                if (url.hostname === 'publish.twitter.com' && url.searchParams.get('url')?.includes('/999')) {
                    return { status: 404, headers: {} as Record<string, string>, body: new Uint8Array(0) };
                }
                if (url.hostname === 'api.fxtwitter.com' && url.pathname.includes('/999')) {
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(
                            JSON.stringify({
                                tweet: {
                                    text: 'Fallback via fxtwitter works cleanly.',
                                    author: { name: 'Jane Doe', screen_name: 'janedoe' },
                                },
                            }),
                        ),
                    };
                }
                if (url.hostname === 'news.example.com' && url.pathname === '/article') {
                    return {
                        status: 200,
                        headers: { 'content-type': 'text/html; charset=utf-8' },
                        body: Buffer.from(
                            '<html><head><meta property="og:title" content="Linux 7.0 freigegeben"><meta property="og:description" content="Der neue Kernel bringt bessere Scheduler-Latenz und Rust-Treiber."><meta property="og:site_name" content="Example News"></head></html>',
                        ),
                    };
                }
                if (url.hostname === 'blocked.example.com') {
                    return {
                        status: 200,
                        headers: { 'content-type': 'text/html' },
                        body: Buffer.from('<html><head><title>Just a moment...</title></head></html>'),
                    };
                }
                return { status: 404, headers: {} as Record<string, string>, body: new Uint8Array(0) };
            },
        });

        const yt = await svc.fetchPreview('https://youtu.be/dQw4w9WgXcQ');
        assert.ok(yt);
        assert.equal(yt.kind, 'youtube');
        assert.equal(yt.formattedText, '*Rick Astley - Never Gonna Give You Up* (YouTube · Rick Astley)');

        // Cached hit should not issue another fetch
        const beforeCount = fetchCount;
        const ytCached = await svc.fetchPreview('https://youtu.be/dQw4w9WgXcQ');
        assert.deepEqual(ytCached, yt);
        assert.equal(fetchCount, beforeCount);

        const x1 = await svc.fetchPreview('https://x.com/jack/status/20');
        assert.ok(x1);
        assert.equal(x1.kind, 'x');
        assert.equal(x1.formattedText, '*Jack Dorsey (@jack)* auf X:\njust setting up my twttr');

        const x2 = await svc.fetchPreview('https://x.com/janedoe/status/999');
        assert.ok(x2);
        assert.equal(x2.kind, 'x');
        assert.equal(x2.formattedText, '*Jane Doe (@janedoe)* auf X:\nFallback via fxtwitter works cleanly.');

        const web = await svc.fetchPreview('https://news.example.com/article');
        assert.ok(web);
        assert.equal(web.kind, 'web');
        assert.equal(
            web.formattedText,
            '*Linux 7.0 freigegeben* (Example News)\nDer neue Kernel bringt bessere Scheduler-Latenz und Rust-Treiber.',
        );

        // Cloudflare challenge boilerplate should return null
        assert.equal(await svc.fetchPreview('https://blocked.example.com/'), null);
    });
});

describe('POST /v1/link-preview HTTP endpoint', () => {
    it('enforces webgui-only scope, rejects private URLs with 400, and returns preview JSON', async () => {
        const meta = new CoreMetaStore(':memory:');
        const webguiToken = 'webgui-link-preview-token-123456';
        const assistToken = 'assist-link-preview-token-123456';

        const auth = new AuthEngine({
            profile: 'alex',
            profileKind: 'personal',
            tokens: [
                { id: 'webgui', scope: 'webgui', tokenSha256Hex: sha256Hex(webguiToken) },
                { id: 'assist', scope: 'assist', tokenSha256Hex: sha256Hex(assistToken) },
            ],
        });

        const runtime: ThreemaRuntime = {
            getStatus: () => ({ state: 'ready', connected: true, ready: true, pinsLoaded: true, pinCount: 1 }),
            listConversations: async () => [],
            getConversation: async () => null,
            getMessages: async () => [],
            sendTextMessage: async () => ({ threemaMsgId: 'm1' }),
            sendFileMessage: async () => ({ threemaMsgId: 'f1' }),
            markRead: async () => undefined,
            getMedia: async () => null,
            onEvent: () => () => undefined,
            close: async () => undefined,
        };

        const linkPreview = new LinkPreviewService({
            resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 }],
            customFetch: async (url) => {
                if (url.hostname === 'www.youtube.com' && url.pathname === '/oembed') {
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(JSON.stringify({ title: 'Demo Video', author_name: 'Demo Channel' })),
                    };
                }
                return { status: 404, headers: {} as Record<string, string>, body: new Uint8Array(0) };
            },
        });

        const server = new ThreemaCoreServer({
            host: '127.0.0.1',
            port: 0,
            auth,
            meta,
            runtime,
            linkPreview,
            logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
        });
        const addr = await server.start();
        const base = `http://${addr.host}:${addr.port}`;

        try {
            // Unauthenticated -> 401
            const r401 = await fetch(`${base}/v1/link-preview`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
            });
            assert.equal(r401.status, 401);

            // assist scope -> 403
            const r403 = await fetch(`${base}/v1/link-preview`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${assistToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
            });
            assert.equal(r403.status, 403);

            // webgui scope + private URL -> 400
            const r400 = await fetch(`${base}/v1/link-preview`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${webguiToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ url: 'http://192.168.0.1/' }),
            });
            assert.equal(r400.status, 400);
            const errBody = (await r400.json()) as { error: { code: string } };
            assert.equal(errBody.error.code, 'INVALID_URL');

            // webgui scope + YouTube URL -> 200 found
            const r200 = await fetch(`${base}/v1/link-preview`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${webguiToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ url: 'https://youtu.be/dQw4w9WgXcQ' }),
            });
            assert.equal(r200.status, 200);
            const okBody = (await r200.json()) as {
                found: boolean;
                preview?: { title: string; formattedText: string };
            };
            assert.equal(okBody.found, true);
            assert.equal(okBody.preview?.title, 'Demo Video');
            assert.equal(okBody.preview?.formattedText, '*Demo Video* (YouTube · Demo Channel)');

            // webgui scope + missing metadata -> 200 found:false
            const rMiss = await fetch(`${base}/v1/link-preview`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${webguiToken}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ url: 'https://missing.example.com/nope' }),
            });
            assert.equal(rMiss.status, 200);
            const missBody = (await rMiss.json()) as { found: boolean };
            assert.equal(missBody.found, false);
        } finally {
            await server.close();
            meta.close();
        }
    });
});

describe('YouTube timestamp context (Stage A)', () => {
    it('parses timestamp query params, chapters, and timedtext/srv3 excerpts cleanly', () => {
        assert.equal(parseYouTubeTimestampSeconds('424'), 424);
        assert.equal(parseYouTubeTimestampSeconds('424s'), 424);
        assert.equal(parseYouTubeTimestampSeconds('7m4s'), 424);
        assert.equal(parseYouTubeTimestampSeconds('1h02m03s'), 3723);
        assert.equal(parseYouTubeTimestampSeconds('0'), null);
        assert.equal(parseYouTubeTimestampSeconds('0s'), null);
        assert.equal(parseYouTubeTimestampSeconds('-10'), null);
        assert.equal(parseYouTubeTimestampSeconds('999999'), null);
        assert.equal(parseYouTubeTimestampSeconds('nope'), null);

        assert.equal(formatTimestampHms(424), '07:04');
        assert.equal(formatTimestampHms(3723), '1:02:03');

        const target = extractYouTubeTarget(new URL('https://youtu.be/xsU5CljEWkI?si=abc&t=424'));
        assert.deepEqual(target, {
            videoId: 'xsU5CljEWkI',
            canonicalWatchUrl: 'https://www.youtube.com/watch?v=xsU5CljEWkI',
            timestampSec: 424,
        });

        const startTarget = extractYouTubeTarget(new URL('https://www.youtube.com/watch?v=xsU5CljEWkI&start=95'));
        assert.equal(startTarget?.timestampSec, 95);

        const chapters = parseYouTubeChapters(
            'Intro text\n0:00 Begrüßung\n03:15 - Warum Bier statt Gin?\n1:02:00 Fazit\n',
        );
        assert.equal(chapters.length, 3);
        assert.equal(findChapterAtTimestamp(chapters, 424)?.title, 'Warum Bier statt Gin?');
        assert.equal(findChapterAtTimestamp(chapters, 3800)?.title, 'Fazit');

        // Random mid-video timestamp without 0:00 start is not a chapter list
        assert.deepEqual(parseYouTubeChapters('Check 07:04 for the joke\n09:12 another moment'), []);

        const xml = `<?xml version="1.0" encoding="utf-8"?><transcript>
            <text start="10.0" dur="3.0">Way earlier text</text>
            <text start="417.0" dur="3.0">[Music]</text>
            <text start="418.0" dur="4.0">&gt;&gt; If gin had never existed, what would your business sell?</text>
            <text start="424.0" dur="5.0">&gt;&gt; Wine is difficult &amp; whiskey takes 10 years, so probably beer.</text>
        </transcript>`;
        const excerpt = extractTimedTextExcerpt(xml, 424, 160);
        assert.ok(excerpt);
        assert.ok(excerpt.includes('If gin had never existed'));
        assert.ok(excerpt.includes('Wine is difficult & whiskey takes 10 years'));
        assert.ok(!excerpt.includes('[Music]'));

        const srv3 = `<timedtext><body><p t="423000" d="4000"><s>Hello </s><s>from srv3 captions!</s></p></body></timedtext>`;
        assert.equal(extractTimedTextExcerpt(srv3, 424), 'Hello from srv3 captions!');

        // Sentence alignment: never start or end mid-sentence when punctuation is present
        const multiSentenceXml = `<transcript>
            <text start="90.0" dur="4.0">clipped fragment from earlier sentence</text>
            <text start="111.0" dur="4.0">Was ist das Lächerlichste, für das du jemals viel Geld ausgegeben hast?</text>
            <text start="116.0" dur="3.0">Diese Strickjacke z. B. war sehr teuer.</text>
            <text start="120.0" dur="4.0">Ich dachte, du würdest etwas von Dr. May sagen.</text>
            <text start="126.0" dur="8.0">Dieser nächste Satz ist absichtlich extrem lang, damit er nicht mehr komplett in das kleine Budget passt und deshalb gar nicht erst halb angehängt wird.</text>
        </transcript>`;
        const aligned = extractTimedTextExcerpt(multiSentenceXml, 120, 175);
        assert.ok(aligned);
        assert.ok(aligned.startsWith('Diese Strickjacke z. B. war sehr teuer.'), `unexpected start: ${aligned}`);
        assert.ok(aligned.endsWith('Dr. May sagen.'), `unexpected end (must not chop next sentence): ${aligned}`);
        assert.ok(!aligned.includes('clipped fragment'));
        assert.ok(!aligned.includes('absichtlich extrem lang'));

        // Overlong single run-on sentence falls back to clause boundary cleanly with ellipsis
        const runOnXml = `<transcript>
            <text start="50.0" dur="10.0">Das ist ein einziger sehr langer Satz ohne Punkt, der viele Nebensätze enthält, damit das Fallback sauber am Komma trennt und nicht mitten im Wort aufhört.</text>
        </transcript>`;
        const runOn = extractTimedTextExcerpt(runOnXml, 52, 95);
        assert.ok(runOn);
        assert.ok(runOn.endsWith('…'));
        assert.ok(runOn.length <= 95);
    });

    it('prefers chapters (skipping caption fetch) and caches videoId across timestamps', async () => {
        const publicDns = async () => [{ address: '142.250.185.206', family: 4 as const }];
        let playerCalls = 0;
        let captionCalls = 0;

        const svc = new LinkPreviewService({
            resolveAddresses: publicDns,
            customFetch: async (url, opts) => {
                if (url.pathname === '/oembed') {
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(JSON.stringify({ title: 'Tech Talk', author_name: 'Demo Channel' })),
                    };
                }
                if (url.pathname === '/youtubei/v1/player' && opts.method === 'POST') {
                    playerCalls++;
                    const parsed = JSON.parse(opts.body ?? '{}') as { videoId?: string };
                    if (parsed.videoId === 'chapVid12345') {
                        return {
                            status: 200,
                            headers: { 'content-type': 'application/json' },
                            body: Buffer.from(
                                JSON.stringify({
                                    videoDetails: {
                                        shortDescription: '0:00 Start\n05:00 Deep Dive\n10:00 Outro',
                                    },
                                    captions: {
                                        playerCaptionsTracklistRenderer: {
                                            captionTracks: [
                                                {
                                                    languageCode: 'de',
                                                    baseUrl: 'https://www.youtube.com/api/timedtext?v=chapVid12345',
                                                },
                                            ],
                                        },
                                    },
                                }),
                            ),
                        };
                    }
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(
                            JSON.stringify({
                                videoDetails: { shortDescription: 'No chapters here.' },
                                captions: {
                                    playerCaptionsTracklistRenderer: {
                                        captionTracks: [
                                            {
                                                languageCode: 'en',
                                                kind: 'asr',
                                                baseUrl: 'https://www.youtube.com/api/timedtext?v=capVid123456',
                                            },
                                        ],
                                    },
                                },
                            }),
                        ),
                    };
                }
                if (url.pathname === '/api/timedtext') {
                    captionCalls++;
                    return {
                        status: 200,
                        headers: { 'content-type': 'text/xml' },
                        body: Buffer.from(
                            '<transcript><text start="118.0" dur="4.0">Early section about caching.</text><text start="422.0" dur="5.0">Later section about circuit breakers.</text></transcript>',
                        ),
                    };
                }
                return { status: 404, headers: {} as Record<string, string>, body: new Uint8Array(0) };
            },
        });

        // 1. Video with chapters -> no caption fetch needed
        const chapRes = await svc.fetchPreview('https://youtu.be/chapVid12345?t=360');
        assert.ok(chapRes);
        assert.equal(chapRes.timestampSec, 360);
        assert.equal(chapRes.description, 'Kapitel: Deep Dive');
        assert.equal(chapRes.formattedText, '*Tech Talk* (YouTube · Demo Channel · ab 06:00)\nKapitel: Deep Dive');
        assert.equal(playerCalls, 1);
        assert.equal(captionCalls, 0);

        // 2. Video with captions -> fetches timedtext once, then reuses videoId cache for a second timestamp
        const cap1 = await svc.fetchPreview('https://youtu.be/capVid123456?t=424');
        assert.ok(cap1);
        assert.equal(cap1.description, '„Later section about circuit breakers.“');
        assert.equal(playerCalls, 2);
        assert.equal(captionCalls, 1);

        const cap2 = await svc.fetchPreview('https://youtu.be/capVid123456?t=120');
        assert.ok(cap2);
        assert.equal(cap2.description, '„Early section about caching.“');
        assert.equal(playerCalls, 2, 'second timestamp on same video should reuse videoId cache');
        assert.equal(captionCalls, 1);
    });

    it('degrades gracefully on slow InnerTube, rejects untrusted caption hosts, and trips circuit breaker', async () => {
        const publicDns = async () => [{ address: '142.250.185.206', family: 4 as const }];
        let evilCaptionFetched = false;
        let playerCalls = 0;

        // Untrusted caption host must never be fetched
        const ssrfSvc = new LinkPreviewService({
            resolveAddresses: publicDns,
            customFetch: async (url) => {
                if (url.pathname === '/oembed') {
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(JSON.stringify({ title: 'Safe Video', author_name: 'Host' })),
                    };
                }
                if (url.pathname === '/youtubei/v1/player') {
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(
                            JSON.stringify({
                                videoDetails: { shortDescription: '' },
                                captions: {
                                    playerCaptionsTracklistRenderer: {
                                        captionTracks: [
                                            { languageCode: 'de', baseUrl: 'https://evil.example.com/captions.xml' },
                                        ],
                                    },
                                },
                            }),
                        ),
                    };
                }
                if (url.hostname === 'evil.example.com') {
                    evilCaptionFetched = true;
                }
                return { status: 404, headers: {} as Record<string, string>, body: new Uint8Array(0) };
            },
        });
        const ssrfRes = await ssrfSvc.fetchPreview('https://youtu.be/safeVid12345?t=60');
        assert.ok(ssrfRes);
        assert.equal(evilCaptionFetched, false);
        assert.equal(ssrfRes.formattedText, '*Safe Video* (YouTube · Host · ab 01:00)');

        // Timeout + circuit breaker after 3 consecutive InnerTube failures
        const flakySvc = new LinkPreviewService({
            resolveAddresses: publicDns,
            youtubeContextTimeoutMs: 120,
            customFetch: async (url, opts) => {
                if (url.pathname === '/oembed') {
                    return {
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: Buffer.from(JSON.stringify({ title: 'Fast OEmbed', author_name: 'Channel' })),
                    };
                }
                if (url.pathname === '/youtubei/v1/player') {
                    playerCalls++;
                    if (playerCalls === 1) {
                        // Simulate slow hang exceeding youtubeContextTimeoutMs
                        await new Promise<void>((resolve, reject) => {
                            const timer = setTimeout(resolve, 2_000);
                            opts.signal.addEventListener(
                                'abort',
                                () => {
                                    clearTimeout(timer);
                                    reject(new Error('aborted'));
                                },
                                { once: true },
                            );
                        });
                    }
                    return { status: 429, headers: {} as Record<string, string>, body: new Uint8Array(0) };
                }
                return { status: 404, headers: {} as Record<string, string>, body: new Uint8Array(0) };
            },
        });

        for (const id of ['failVid00001', 'failVid00002', 'failVid00003', 'failVid00004']) {
            const res = await flakySvc.fetchPreview(`https://youtu.be/${id}?t=42`);
            assert.ok(res);
            assert.equal(res.formattedText, '*Fast OEmbed* (YouTube · Channel · ab 00:42)');
        }
        assert.equal(playerCalls, 3, '4th video should skip InnerTube while circuit breaker is open');
    });
});

describe('LinkPreviewService cache discipline (monotonic TTL, LRU, no negative error caching)', () => {
    it('uses monotonic clock for TTL, refreshes LRU on hit, and never caches transient failures', async () => {
        let clockMs = 1_000;
        let transientFlake = true;
        const callsByPath: Record<string, number> = {};

        const svc = new LinkPreviewService({
            now: () => clockMs,
            cacheTtlMs: 10_000,
            maxCacheEntries: 2,
            resolveAddresses: async () => [{ address: '93.184.216.34', family: 4 as const }],
            customFetch: async (url) => {
                callsByPath[url.pathname] = (callsByPath[url.pathname] ?? 0) + 1;
                if (url.pathname === '/flaky' && transientFlake) {
                    return { status: 503, headers: {} as Record<string, string>, body: new Uint8Array(0) };
                }
                return {
                    status: 200,
                    headers: { 'content-type': 'text/html; charset=utf-8' },
                    body: Buffer.from(`<html><head><title>Page ${url.pathname}</title></head></html>`),
                };
            },
        });

        // 1. Transient error must NOT be cached
        assert.equal(await svc.fetchPreview('https://cache.example.com/flaky'), null);
        transientFlake = false;
        const recovered = await svc.fetchPreview('https://cache.example.com/flaky');
        assert.ok(recovered);
        assert.equal(recovered.title, 'Page /flaky');
        assert.equal(callsByPath['/flaky'], 2);

        // 2. LRU eviction: fill /a and /b (evicting /flaky), touch /a, insert /c -> /b evicted, /a retained
        assert.ok(await svc.fetchPreview('https://cache.example.com/a'));
        assert.ok(await svc.fetchPreview('https://cache.example.com/b'));
        assert.ok(await svc.fetchPreview('https://cache.example.com/a')); // refresh /a recency
        assert.equal(callsByPath['/a'], 1);
        assert.ok(await svc.fetchPreview('https://cache.example.com/c'));
        assert.ok(await svc.fetchPreview('https://cache.example.com/a')); // still cached!
        assert.equal(callsByPath['/a'], 1, '/a must survive eviction because it was touched');
        assert.ok(await svc.fetchPreview('https://cache.example.com/b')); // evicted -> refetched
        assert.equal(callsByPath['/b'], 2, '/b should have been evicted as LRU');

        // 3. Monotonic TTL expiry
        clockMs += 10_001;
        assert.ok(await svc.fetchPreview('https://cache.example.com/b'));
        assert.equal(callsByPath['/b'], 3, 'expired entry must refetch after monotonic TTL');
    });
});

describe('LinkPreviewClient (web/link-preview-client.js)', () => {
    const mkPreview = (title: string) => ({
        url: 'https://news.example.com/story',
        kind: 'web',
        title,
        siteName: 'Example News',
        formattedText: `*${title}* (Example News)`,
    });

    it('normalizes URLs, validates payloads, and serves synchronous LRU hits without extra network calls', async () => {
        assert.equal(
            normalizeLinkPreviewUrl('  HTTPS://Example.COM/path?a=1#frag  '),
            'https://example.com/path?a=1',
        );
        assert.equal(normalizeLinkPreviewUrl('javascript:alert(1)'), null);
        assert.equal(normalizeLinkPreviewUrl('https://user:pass@example.com/'), null);
        assert.equal(isValidLinkPreviewPayload(mkPreview('Ok')), true);
        assert.equal(isValidLinkPreviewPayload({ title: '', formattedText: '' }), false);
        assert.equal(isValidLinkPreviewPayload(null), false);

        let clockMs = 100;
        let fetches = 0;
        const client = new LinkPreviewClient({
            now: () => clockMs,
            ttlMs: 5_000,
            maxEntries: 2,
            fetchPreview: async (url: string) => {
                fetches++;
                return mkPreview(`Title ${url}`);
            },
        });

        assert.equal(client.getCached('https://example.com/1#top'), null);
        const p1 = await client.resolve('https://example.com/1#top');
        assert.ok(p1);
        assert.equal(fetches, 1);

        // Repeat with different hash & uppercase host -> synchronous 0ms hit, zero extra fetch
        const syncHit = client.getCached('HTTPS://EXAMPLE.COM/1#bottom');
        assert.deepEqual(syncHit, p1);
        assert.equal(fetches, 1);

        // LRU eviction: add /2, touch /1, add /3 -> /2 evicted, /1 kept
        await client.resolve('https://example.com/2');
        assert.ok(client.getCached('https://example.com/1'));
        await client.resolve('https://example.com/3');
        assert.equal(client.size, 2);
        assert.ok(client.getCached('https://example.com/1'));
        assert.equal(client.getCached('https://example.com/2'), null);

        // Monotonic TTL expiry
        clockMs += 5_001;
        assert.equal(client.getCached('https://example.com/1'), null);
        assert.equal(client.size, 1);
    });

    it('coalesces concurrent fetches, fences stale writes, never caches errors, and bounds waitForInFlight without aborting background warmup', async () => {
        let clockMs = 0;
        let fetchCount = 0;
        let resolveSlow: ((v: unknown) => void) | null = null;
        let slowAborted = false;

        const client = new LinkPreviewClient({
            now: () => clockMs,
            ttlMs: 60_000,
            fetchTimeoutMs: 5_000,
            fetchPreview: async (url: string, opts: { signal: AbortSignal }) => {
                fetchCount++;
                if (url.endsWith('/error')) {
                    throw new Error('network down');
                }
                if (url.endsWith('/empty')) {
                    return null;
                }
                if (url.endsWith('/slow')) {
                    return await new Promise((resolve) => {
                        opts.signal.addEventListener('abort', () => {
                            slowAborted = true;
                            resolve(null);
                        });
                        resolveSlow = resolve;
                    });
                }
                return mkPreview('Fast');
            },
        });

        // Errors & empty responses never enter cache
        assert.equal(await client.resolve('https://example.com/error'), null);
        assert.equal(await client.resolve('https://example.com/empty'), null);
        assert.equal(client.size, 0);

        // Coalescing: two concurrent resolves issue only 1 fetch
        const r1 = client.resolve('https://example.com/slow');
        const r2 = client.resolve('https://example.com/slow');
        assert.equal(fetchCount, 3);
        assert.equal(client.isInFlight('https://example.com/slow'), true);

        // Grace wait times out cleanly at 30ms WITHOUT aborting the background fetch
        const timedOut = await client.waitForInFlight('https://example.com/slow', 30);
        assert.equal(timedOut, null);
        assert.equal(slowAborted, false, 'grace-wait timeout must NOT abort background fetch');
        assert.equal(client.isInFlight('https://example.com/slow'), true);

        // Background fetch finishes -> both coalesced callers & cache receive the preview
        const slowPreview = mkPreview('Slow Story');
        resolveSlow!(slowPreview);
        const [res1, res2] = await Promise.all([r1, r2]);
        assert.deepEqual(res1, slowPreview);
        assert.deepEqual(res2, slowPreview);
        assert.deepEqual(client.getCached('https://example.com/slow'), slowPreview);

        // waitForInFlight resolves immediately when cache is warm
        assert.deepEqual(await client.waitForInFlight('https://example.com/slow', 10), slowPreview);

        // clear() wipes cache, aborts active fetches, and epoch-fences late resolvers
        let resolvePreLogout: ((v: unknown) => void) | null = null;
        let preLogoutAborted = false;
        const client2 = new LinkPreviewClient({
            now: () => clockMs,
            fetchPreview: async (_url: string, opts: { signal: AbortSignal }) =>
                await new Promise((resolve) => {
                    opts.signal.addEventListener('abort', () => {
                        preLogoutAborted = true;
                    });
                    resolvePreLogout = resolve;
                }),
        });
        const preLogoutPromise = client2.resolve('https://example.com/private');
        client2.clear();
        assert.equal(preLogoutAborted, true);
        // Even if an underlying transport ignores AbortSignal and still resolves, epoch fence drops it
        resolvePreLogout!(mkPreview('Leaked Secret'));
        assert.equal(await preLogoutPromise, null);
        assert.equal(client2.getCached('https://example.com/private'), null);

        // Strict writer fencing via _storeCache: older startedAt cannot overwrite newer entry
        clockMs = 1000;
        client2._storeCache('https://example.com/race', mkPreview('Fresh'), 500);
        client2._storeCache('https://example.com/race', mkPreview('Stale'), 200);
        assert.equal(client2.getCached('https://example.com/race')?.title, 'Fresh');
    });
});
