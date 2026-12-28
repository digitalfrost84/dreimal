// Minimal, security-first Service Worker for Dreimal WebGUI PWA.
// Strictly caches ONLY public static app-shell assets — NEVER /v1/*, /auth/*, or private media.

const CACHE_PREFIX = 'dreimal-shell-';
const CACHE_NAME = `${CACHE_PREFIX}v14`;

const SHELL_PATHS = new Set([
  '/',
  '/index.html',
  '/share',
  '/share/',
  '/tokens.css',
  '/app.css',
  '/app.js',
  '/session-boot.js',
  '/message-history.js',
  '/message-actions.js',
  '/media-composer.js',
  '/chat-actions.js',
  '/manage-dialogs.js',
  '/dictation.js',
  '/dictation-worklet.js',
  '/word-predict.js',
  '/word-predict-prose.js',
  '/word-predict-worker.js',
  '/theme-init.js',
  '/emojis.js',
  '/emoji-render.js',
  '/text-format.js',
  '/clean-links.js',
  '/clean-urls-rules.js',
  '/link-preview-client.js',
  '/share-target.js',
  '/doodle.svg',
  '/doodle-dark.svg',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/themes/registry.json',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-192.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
]);

function isImmutableAssetPath(pathname) {
  return (
    /^\/emoji\/twemoji\/[0-9a-f]{2,6}(?:-[0-9a-f]{2,6}){0,10}\.svg$/.test(pathname) ||
    /^\/fonts\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.woff2$/.test(pathname) ||
    pathname === '/word-predict/word-predict.wasm' ||
    pathname === '/word-predict/web-prior-en-de.piwp'
  );
}

function isCacheableShellPath(pathname) {
  return (
    SHELL_PATHS.has(pathname) ||
    isImmutableAssetPath(pathname) ||
    /^\/themes\/[a-z0-9-]+\.css$/.test(pathname) ||
    /^\/fonts\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.css$/.test(pathname)
  );
}

const PRECACHE_URLS = [
  '/',
  '/tokens.css?v=18',
  '/app.css?v=42',
  '/app.js?v=62',
  '/session-boot.js?v=1',
  '/message-history.js?v=3',
  '/message-actions.js?v=8',
  '/media-composer.js?v=7',
  '/chat-actions.js?v=6',
  '/manage-dialogs.js?v=5',
  '/dictation.js?v=11',
  '/dictation-worklet.js?v=11',
  '/word-predict.js?v=15',
  '/word-predict-prose.js?v=3',
  '/word-predict-worker.js?v=3',
  '/theme-init.js?v=15',
  '/emojis.js?v=8',
  '/emoji-render.js?v=15',
  '/text-format.js?v=1',
  '/clean-links.js?v=1',
  '/clean-urls-rules.js?v=1',
  '/link-preview-client.js?v=1',
  '/share-target.js?v=1',
  '/doodle.svg',
  '/doodle-dark.svg',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/themes/registry.json?v=12',
  '/icon-192.png',
  '/icon-512.png',
];

function isCacheableShellResponse(response) {
  if (!response || !response.ok || response.redirected || response.type !== 'basic') {
    return false;
  }
  const cc = response.headers.get('cache-control') || '';
  if (/(?:^|,)\s*(?:no-store|private)(?:\s|,|=|$)/i.test(cc)) {
    return false;
  }
  if (response.headers.has('set-cookie') || response.headers.has('www-authenticate')) {
    return false;
  }
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          PRECACHE_URLS.map((url) =>
            fetch(url, { cache: 'no-cache' })
              .then((res) => (isCacheableShellResponse(res) ? cache.put(url, res) : undefined))
              .catch(() => undefined),
          ),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const type = event.data?.type;
  if (type === 'SKIP_WAITING') {
    void self.skipWaiting();
  } else if (type === 'CLEAR_CACHE') {
    event.waitUntil(
      caches
        .keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith(CACHE_PREFIX)).map((k) => caches.delete(k)))),
    );
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') {
    return;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }

  // Never intercept authenticated API, auth, or WebSocket endpoints.
  if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/auth/')) {
    return;
  }

  // Only handle known static app-shell assets, themes, fonts, and top-level navigations.
  if (!isCacheableShellPath(url.pathname)) {
    return;
  }

  // Immutable static assets (Twemoji SVGs, self-hosted WOFF2 fonts): cache-first for instant rendering.
  if (isImmutableAssetPath(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (isCacheableShellResponse(response)) {
          event.waitUntil(cache.put(request, response.clone()).catch(() => undefined));
        }
        return response;
      }),
    );
    return;
  }

  // Never persist /share?... requests (which contain private shared URLs/text in the query string)
  // into Cache Storage; fall back to cached `/` shell on offline/5xx.
  const isShareRoute = url.pathname === '/share' || url.pathname === '/share/';

  // Network-first so server updates take effect immediately; fall back to cached shell
  // both when offline AND on 5xx gateway errors (e.g. 502 while daemon restarts), so
  // session-boot.js can display #boot-view and auto-recover instead of Chrome's raw 502 page.
  async function matchShellCache() {
    const cache = await caches.open(CACHE_NAME);
    if (!isShareRoute) {
      const exact = await cache.match(request);
      if (exact) return exact;
      const byPath = await cache.match(request, { ignoreSearch: true });
      if (byPath) return byPath;
    }
    if (request.mode === 'navigate' || isShareRoute) {
      const targetRoot = '/';
      const root = await cache.match(targetRoot, { ignoreSearch: true });
      if (root) return root;
    }
    return null;
  }

  event.respondWith(
    fetch(request)
      .then(async (response) => {
        if (response.status >= 500) {
          const fallback = await matchShellCache();
          if (fallback) return fallback;
          return response;
        }
        if (!isShareRoute && isCacheableShellResponse(response)) {
          const clone = response.clone();
          event.waitUntil(
            caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(request, clone))
              .catch(() => undefined),
          );
        }
        return response;
      })
      .catch(async () => {
        const fallback = await matchShellCache();
        if (fallback) return fallback;
        return new Response('Offline — Dreimal ist momentan nicht erreichbar.', {
          status: 503,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }),
  );
});
