# Dreimal — Web App, Mobile Install, Themes & Dictation

**Dreimal** ships a self-hosted browser client under `web/` served directly by `ThreemaCoreServer`. On Android and iPhone (over HTTPS), you can add it to your home screen so it opens full-screen like a regular app — no app store required (a Progressive Web App / PWA).

---

## 1. Web & Mobile App (`/`)

### Threema 2.0 Feature Parity
- **Conversations & Navigation:** Adaptive desktop 2-column & mobile Material-3 bottom-navigation layout, pinned/archived chats, dedicated Archive view, unread badge + `Ungelesene Nachrichten` divider, live incoming/outgoing typing indicators, full-text search with jump-to-context (`?around=`), and opt-in Web Notifications.
- **Messages & Formatting:** Native Threema markup rendering (`*bold*`, `_italic_`, `~strikethrough~`), self-hosted Twemoji SVGs (`/emoji/twemoji/*.svg`, sandboxed CSP), burst-grouped chat bubbles, monotonic delivery status icons (`pending` → `sent` → `delivered` → `read` / `error`), automatic SSRF-hardened link previews (`POST /v1/link-preview`), and **Clean Links on Paste** (`web/clean-links.js`, enabled by default, synced across devices) which strips tracking parameters (Brave `clean-urls.json` + global click IDs like `fbclid`/`gclid`/`msclkid` + Amazon `/dp/<ASIN>` path cleanup) locally in the browser with an inline *Original* restore toast.
- **Message Actions (`web/message-actions.js`):** Hover/long-press menu with quotes/replies (`quoteMessageId` + jump-to-original), quick emoji reactions & searchable emoji picker, inline editing with edit history, delete for everyone vs. local removal, multi-target forwarding (up to 25 chats), copy text, and message-info dialog.
- **Media, Polls & Mentions (`web/media-composer.js`):** Lazy-loaded inline `<audio controls>` and `<video controls>`, `MediaRecorder` voice messages, transparent stickers, multi-file staging, interactive poll cards & poll creator dialog, and group `@mention` autocomplete.
- **Contacts, Groups & Settings (`web/manage-dialogs.js`):** Contact lookup/create/edit, group create/rename/members/leave/disband/delete, and Threema profile/privacy/blocklist/device settings (`/v1/threema-settings`).

### Reliability, Offline & Security
- **Resilient Session Boot (`web/session-boot.js`):** Only HTTP `200 { authenticated: true }` enters the app; only HTTP `401 { authenticated: false }` logs out and wipes caches. Transient `5xx`, timeouts, or offline states stay in a non-destructive reconnecting screen with bounded exponential backoff (`500 ms`–`15 s`) and instant retry on `online`/`visibilitychange`.
- **Warm History & Offline Outbox (`web/message-history.js`, `web/app.js`):** IndexedDB + RAM message cache paired with the server's read-ahead cache (`src/message-cache.ts`) for smooth upward scrolling, plus a durable browser offline outbox with pending-message retry UI.
- **Installable & Security-First (`web/sw.js`, `web/manifest.webmanifest`):** Shell-only Service Worker that caches **only** static app-shell assets (HTML/CSS/JS/fonts/Twemoji) for fast startup and home-screen install, and **never** caches `/v1/*`, `/auth/*`, or decrypted media. Falls back cleanly to cached shell on 5xx gateway errors. Enforces strict CSP + Trusted Types.

### Desktop & Mobile Preview

| Desktop — Threema Dark (`Inter`) | Mobile App (`390×844`, Bottom Nav) |
|---|---|
| ![WebGUI Threema Dark](screenshots/webgui-threema-dark.png) | <img src="screenshots/webgui-mobile-dark.png" alt="Mobile App Threema Dark" width="240"> |

---

## 2. Design, Typography, Responsive Rendering & Speed

A chat client lives on your screen all day — it should feel calm, crisp, and effortless on every device, not like an afterthought bolted onto a backend.

### Typography Built for Reading (18 Self-Hosted Fonts)

Instead of shipping a single system font or pulling external webfont CDNs, Dreimal bundles **18 hand-picked SIL OFL typefaces** locally under `web/fonts/*.woff2` in three distinct styles:

- **Sans-Serif (11)** — `System`, `Inter`, `Geist`, `Plus Jakarta Sans`, `Figtree`, `Public Sans`, `IBM Plex Sans`, `Atkinson Hyperlegible Next`, `Space Grotesk`, `Work Sans`, `DM Sans`. Clean, screen-first faces ranging from neutral industrial precision (`IBM Plex Sans`) to maximum character clarity (`Atkinson Hyperlegible`, where `0`/`O` and `1`/`l`/`I` are unmistakable).
- **Chat-Serif Pairings (4)** — `Domine`, `Literata`, `Bitter`, `Lora`. Keeps menus, headers, and sidebars in a crisp Sans-Serif while rendering your actual conversation bubbles in a warm, comfortable reading serif.
- **Monospace (3)** — `Recursive`, `OpenMono`, `JetBrains Mono`. Crisp, structured fixed-width options for people who love a clean technical look.

Switching between any of these 18 fonts feels natural right away: visual letter height is balanced across typefaces so text never jumps wildly in size when you change fonts, timestamps stay neatly aligned, and emojis render as sharp self-hosted Twemoji SVGs on every OS.

### 11 Handcrafted Themes (Light & Dark)

Every theme is carefully balanced for **both Light and Dark mode** — and automatically checked for readability so no combination leaves you squinting at low-contrast timestamps or muted links. Your chosen theme, color mode (`System` / `Light` / `Dark`), and font stay in sync across all your open sessions in real time.

| ID | Name | Contrast Target | Character |
|---|---|---|---|
| `threema` | Threema | WCAG AA (≥ 4.5:1) | Default official Threema look (warm charcoal & forest green) |
| `nord` | Nord | WCAG AA (≥ 4.5:1) | Arctic blue-gray & frost accents |
| `solarized` | Solarized | WCAG AA (≥ 4.5:1) | Classic parchment light & deep petrol dark |
| `dracula` | Dracula | WCAG AA (≥ 4.5:1) | Alucard light & Dracula violet dark |
| `catppuccin` | Catppuccin | WCAG AA (≥ 4.5:1) | Latte (light) & Mocha (dark) |
| `gruvbox` | Gruvbox | WCAG AA (≥ 4.5:1) | Warm amber & olive retro palette |
| `tokyo-night` | Tokyo Night | WCAG AA (≥ 4.5:1) | Indigo & ice-blue Day / Night |
| `claw` | OpenClaw | WCAG AA (≥ 4.5:1) | Graphite & coral accent |
| `midnight` | AMOLED Midnight | WCAG AA (≥ 4.5:1) | True `#000000` OLED dark with emerald |
| `braun` | Braun / Rams | WCAG AA (≥ 4.5:1) | Light gray, matte graphite & signal orange, no doodle wallpaper, tightened grid |
| `beacon` | Beacon (AAA) | **WCAG AAA (≥ 7.0:1)** | Maximum readability in bright sunlight |

### Designed for Every Screen — Phone & Desktop

- **Synced look, device-local size:** Theme, Light/Dark mode, and font follow you from PC to phone, while **text scale stays per device** (`Compact`, `Normal`, `Large`, `Extra Large`) — because comfortable reading on a phone differs from a desktop monitor.
- **Smart mobile defaults:** Phones and touch devices automatically start at `Compact` with tightened spacing so more of the conversation fits above the keyboard, while respecting your phone's own OS accessibility text size.
- **Native-feeling mobile layout:** On narrow screens (`≤ 720px`), the desktop two-column view smoothly adapts into a thumb-friendly bottom navigation bar with full notch/safe-area padding, smooth on-screen keyboard resizing, and comfortable touch targets.
- **Zero white flash:** Opening the app in Dark Mode — even on a cold reload — renders in your chosen theme and font immediately without flickering.

### Built to Feel Instant

- **Zero-build, lightweight client:** Pure HTML, CSS, and native ES modules with no heavy SPA runtime.
- **Smooth scrolling & instant chat switching:** Recent chats and messages are served from a warm local IndexedDB/RAM cache paired with a server-side read-ahead cache, so jumping between conversations or scrolling up through history feels immediate.
- **Fast on the wire & light on the CPU:** Pre-compressed assets, instant 304 cache revalidation, and surgical DOM updates keep frame times low even on modest phones.

<details>
<summary><strong>Technical details: CSS tokens, DIN 1450 normalization, WCAG test gate &amp; performance pipeline</strong></summary>

- **Declarative Single Source of Truth:** All themes and fonts live in [`web/themes/registry.json`](../web/themes/registry.json) on top of semantic CSS custom properties (`web/tokens.css`, using native `light-dark()`). Preferences persist in `core-meta.sqlite` via `GET/PATCH /v1/ui-prefs` and broadcast live over WebSocket (`ui.prefs.updated`).
- **FOUC-free `<head>` boot (`web/theme-init.js`):** Synchronously restores cached theme, color scheme, `<meta name="theme-color">`, font stylesheet, and device-local text scale before first paint under strict CSP (`script-src 'self'`, zero inline scripts).
- **DIN 1450 x-height normalization & OS scaling:** Uses `<meta name="text-scale" content="scale">` without locking a fixed root pixel size, applies `font-size-adjust: 0.52` across chat text, previews, and composer inputs so all 18 fonts share the same optical size, enables Inter's OpenType alternates (`cv02`, `cv03`, `cv04`, `cv11`), and sets `font-variant-numeric: tabular-nums` on timestamps and counters.
- **Dark-mode optical font-weight compensation:** Variable fonts step down their optical stroke weight and add subtle bold tracking (`0.012em`) in Dark Mode so light-on-dark headlines and messages stay crisp without halation, while `Beacon` (WCAG AAA) preserves full stroke weights for maximum sunlight legibility.
- **Mobile ergonomics:** Defaults `(max-width: 720px), (pointer: coarse)` to `compact` (`0.85×`, keeping body text above the 12′ critical reading floor per DIN 1450:2013 / Legge & Bigelow), uses `100dvh` + `interactive-widget=resizes-content` + `env(safe-area-inset-*)`, 44px touch targets, and a targeted `@supports (-webkit-touch-callout: none)` rule so iOS Safari never auto-zooms inputs without inflating Android Chrome.
- **Automated WCAG contrast gate (`test/themes.test.ts`):** Every CI run computes relative luminance for **11 themes × 2 modes × 16 foreground/background token pairs** and fails if any pair drops below `4.5:1` (or `7.0:1` for `beacon`).
- **Performance engineering (`scripts/bench-perf.mjs`, `test/perf-http.test.ts`):** `fstat`-pinned in-memory Brotli/gzip static cache with `ETag`/`304`, shell-only Service Worker precaching, `content-visibility: auto` + `contain: layout style` on chat rows and message groups, keyed DOM diffing, WebSocket event coalescing, prepared SQLite statements, and server read-ahead + client IndexedDB warm history (`src/message-cache.ts`, `web/message-history.js`).

</details>

### Settings Dialog (Themes, Fonts & Features)

| Modus & 11 Synced Themes | Sans-Serif Fonts (`Inter`, `Geist`, `IBM Plex`, `Atkinson`, …) |
|---|---|
| ![Settings Themes](screenshots/settings-themes.png) | ![Settings Sans-Serif Fonts](screenshots/settings-fonts.png) |

| Chat-Serif & Monospace Fonts + Font Scale | Dictation, Link Preview & Threema Account |
|---|---|
| ![Settings Serif & Mono Fonts](screenshots/settings-fonts-serif-mono.png) | ![Settings Dictation & Account](screenshots/settings-features.png) |

### Theme & Typography Gallery

| Nord Light (`Domine` Chat-Serif & Group Poll) | Catppuccin Mocha Dark (`Geist`) |
|---|---|
| ![Nord Light](screenshots/webgui-nord-light.png) | ![Catppuccin Dark](screenshots/theme-catppuccin-dark.png) |

| Gruvbox Dark (`IBM Plex Sans`) | Tokyo Night Dark (`JetBrains Mono`) |
|---|---|
| ![Gruvbox Dark](screenshots/theme-gruvbox-dark.png) | ![Tokyo Night Dark](screenshots/theme-tokyo-night-dark.png) |

| Solarized Light (`Literata` Chat-Serif) | Braun / Rams Theme Light (`IBM Plex Sans`) |
|---|---|
| ![Solarized Light](screenshots/theme-solarized-light.png) | ![Braun Light](screenshots/theme-braun-light.png) |

| Beacon WCAG AAA Dark (`Atkinson Hyperlegible`) | |
|---|---|
| ![Beacon AAA Dark](screenshots/theme-beacon-dark.png) | High-contrast (≥ 7:1) palette paired with Atkinson Hyperlegible for unambiguous `0O`/`1lI` characters. |

---

## 3. Voice Dictation (`web/dictation.js`, `web/dictation-worklet.js`)

- Captures microphone audio off the main thread in an `AudioWorklet` (loaded through the narrow Trusted Types policy `threema-worklet`), downsampling/framing into `16 kHz` mono `pcm_s16le` chunks streamed over `WS /v1/dictation`.
- Maintains steady interim preview text across Stop→Drain, enforces strict per-chat draft isolation (switching chats never injects text into the wrong composer), and degrades cleanly if the STT provider circuit breaker opens.
