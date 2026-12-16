# Dreimal — Configuration & Operations Guide

## 0. Building the Threema 2.0 Runtime Bundle (First-Time Setup)

Dreimal does **not** redistribute Threema's proprietary or AGPL-licensed desktop binaries. Before starting or pairing a profile for the first time, build the small local runtime directory (`~/.local/lib/dreimal/runtime/`) once from the official open-source [`threema-desktop`](https://github.com/threema-ch/threema-desktop) repository:

```bash
# 1. Clone and install upstream threema-desktop (in a temporary workspace)
git clone https://github.com/threema-ch/threema-desktop.git /tmp/threema-desktop
cd /tmp/threema-desktop
pnpm install

# 2. Copy Dreimal's adapter entry & Vite config into threema-desktop
cp /path/to/dreimal/adapter/threema-backend-adapter.ts packages/main/cli/threema-backend-adapter.ts
cp /path/to/dreimal/adapter/vite.adapter.config.ts packages/main/vite.adapter.config.ts

# 3. Compile the CommonJS backend bundle (produces dist-adapter/threema-backend.cjs)
pnpm --filter main exec vite build -c vite.adapter.config.ts

# 4. Assemble ~/.local/lib/dreimal/runtime/ (0700)
mkdir -p ~/.local/lib/dreimal/runtime
chmod 700 ~/.local/lib/dreimal/runtime
cp dist-adapter/threema-backend.cjs ~/.local/lib/dreimal/runtime/
cp node_modules/@threema/libthreema-wasm/libthreema_bg.wasm ~/.local/lib/dreimal/runtime/

# 5. Install the two native runtime dependencies matching your local Node.js 24 ABI
cd ~/.local/lib/dreimal/runtime
pnpm add argon2 better-sqlcipher
```

Once assembled, `~/.local/lib/dreimal/runtime/` contains:
- `threema-backend.cjs`
- `libthreema_bg.wasm`
- `node_modules/` (`argon2`, `better-sqlcipher`, and their helpers)

Future updates to `adapter/threema-backend-adapter.ts` do **not** require cloning `threema-desktop` again — use `scripts/build-adapter.mjs` (Section 5 below).

---

## 1. Quick Profile Initialization (`pnpm run init`) & Daemon Configuration Schema

Generate owner-only directories (`0700`), a random database passphrase (`0600`), a 256-bit login token (`0600`), and a validated profile JSON config (`0600`, storing only the token's SHA-256 hash) in a single command:

```bash
pnpm run init                                          # personal profile on 127.0.0.1:18820
pnpm run init -- --profile bot --kind bot --port 18822 # dedicated bot profile
```

`src/init.ts` refuses to overwrite existing configs or secrets unless `--force` is explicitly passed.

Each profile daemon is configured by a single JSON file passed via `--config /path/to/profile.json` or the `DREIMAL_CONFIG` environment variable.

### Mandatory File Permissions

`src/config.ts` and `src/stt/registry.ts` enforce strict `0600` (owner-only) permissions at startup on Linux/Unix for:
- The profile config JSON file
- `passwordFile` (SQLCipher / keystorage passphrase, ≥ 8 chars)
- Any STT `apiKeyFile`

Profile data directories (`profileDir`) should be `0700`. `core-meta.sqlite` is automatically created/chmodded to `0600`.

### Complete Config Example

```json
{
  "profile": "personal",
  "displayName": "Personal",
  "profileKind": "personal",
  "host": "127.0.0.1",
  "port": 18820,
  "profileDir": "/home/<user>/.local/share/dreimal/personal",
  "passwordFile": "/home/<user>/.config/dreimal/personal.pass",
  "metaDbPath": "/home/<user>/.local/share/dreimal/personal/core-meta.sqlite",
  "runtimeDir": "/home/<user>/.local/lib/dreimal/runtime",
  "isOnPrem": false,
  "logLevel": "warn",
  "tokens": [
    {
      "id": "webgui-main",
      "tokenSha256Hex": "<64-char-hex-sha256>",
      "scope": "webgui"
    },
    {
      "id": "openclaw-assist",
      "tokenSha256Hex": "<64-char-hex-sha256>",
      "scope": "assist",
      "readAllowlist": ["contact:ABCD1234"],
      "sendAllowlist": ["contact:ABCD1234"]
    }
  ],
  "dictation": {
    "enabled": true,
    "defaultProvider": "elevenlabs",
    "defaultLanguage": "auto",
    "defaultCleanup": "clean",
    "keyterms": ["Threema", "OpenClaw"],
    "maxConcurrentSessions": 2,
    "maxSessionDurationMs": 300000,
    "connectTimeoutMs": 10000,
    "drainTimeoutMs": 5000,
    "providers": {
      "elevenlabs": {
        "enabled": true,
        "apiKeyFile": "/home/<user>/.config/dreimal/elevenlabs.key",
        "modelId": "scribe_v2_realtime",
        "noVerbatim": true
      }
    }
  }
}
```

### Field Reference

| Field | Required | Default | Notes |
|---|---|---|---|
| `profile` | Yes | — | Matches `/^[a-z0-9_-]{1,32}$/`. |
| `displayName` | No | Capitalized `profile` | Shown in WebGUI header and `/v1/health`. |
| `profileKind` | Yes | — | `"personal"` or `"bot"`. `bot`-scoped tokens are hard-forbidden on `"personal"` profiles. |
| `host` | No | `"127.0.0.1"` | Keep bound to loopback; expose remotely only via an authenticating HTTPS reverse proxy. |
| `port` | No | `18820` | TCP port (`1..65535`). Use distinct ports per profile (e.g., `18820` personal, `18822` bot). |
| `profileDir` | Yes | — | `0700` directory holding `threema.sqlite`, `keystorage.bin`, and encrypted media. |
| `passwordFile` | Yes | — | `0600` file with database passphrase (≥ 8 chars). |
| `metaDbPath` | No | `<profileDir>/core-meta.sqlite` | Path to daemon-owned SQLite WAL sidecar. |
| `runtimeDir` | Yes | — | Directory containing `threema-backend.cjs`, `libthreema_bg.wasm`, and native dependencies (`better-sqlcipher`, `argon2`). |
| `webDir` | No | `<repo>/web` | Override static WebGUI directory. |
| `isOnPrem` | No | `false` | Set `true` only for Threema OnPrem; consumer builds fail closed until SPKI pins load. |
| `logLevel` | No | `"warn"` | `"debug" \| "info" \| "warn" \| "error"`. |
| `tokens` | Yes | — | Non-empty array of `{ id, tokenSha256Hex, scope, revoked?, readAllowlist?, sendAllowlist?, groupAllowlist? }`. |
| `dictation` | No | disabled | Optional STT relay configuration (`src/stt/types.ts`). Relative `apiKeyFile` paths resolve against the config file's directory. |

---

## 2. Token Generation & Rotation

Generate a 256-bit token and its SHA-256 digest:

```bash
TOKEN=$(openssl rand -hex 32)
printf '%s' "$TOKEN" > ~/.config/dreimal/bot.token
chmod 600 ~/.config/dreimal/bot.token
printf '%s' "$TOKEN" | sha256sum | awk '{print $1}'
```

To revoke a token without affecting other clients, set `"revoked": true` on its entry in `tokens` and restart the profile service.

---

## 3. Pairing a New Profile

Each profile must be paired once as a Threema 2.0 Multi-Device companion:

```bash
node src/pair.ts --config ~/.config/dreimal/<profile>.json
```

`src/pair.ts` installs fail-closed TLS SPKI pinning before invoking `pairThreemaProfile()`, runs Device Join, waits for the initial state settle (`5 s`), and exits cleanly.

---

## 4. Running Multiple Profiles with systemd

The template unit [`systemd/dreimal@.service`](../systemd/dreimal@.service) runs one isolated daemon per `%i` instance name with `UMask=0077` and `NoNewPrivileges=true`:

```bash
cp systemd/dreimal@.service ~/.config/systemd/user/
systemctl --user daemon-reload

# Personal profile (e.g., port 18820)
systemctl --user enable --now dreimal@personal.service

# Dedicated bot profile (e.g., port 18822)
systemctl --user enable --now dreimal@bot.service

# Inspect status & logs
systemctl --user status dreimal@personal.service
journalctl --user -u dreimal@personal.service -f
```

Verify health:

```bash
curl -sS -H "Authorization: Bearer $(cat ~/.config/dreimal/webgui.token)" \
  http://127.0.0.1:18820/v1/health | jq .
```

Confirm `ready: true`, `connected: true`, and `pinsLoaded: true`.

---

## 5. Rebuilding the Vendored Adapter Bundle

When editing `adapter/threema-backend-adapter.ts`, rebuild `threema-backend.cjs` deterministically:

```bash
node scripts/build-adapter.mjs \
  --base ~/.local/lib/dreimal/runtime/threema-backend.cjs \
  --out ~/.local/lib/dreimal/runtime/threema-backend.cjs
```

`build-adapter.mjs` preserves the vendored `threema-desktop` prefix, transpiles the adapter into a scoped IIFE, runs `node --check` + a clean subprocess export verification, writes a timestamped `0600` backup, and atomically replaces the target bundle.

---

## 6. Remote Access over HTTPS (Reverse Proxy / Tailscale Serve)

Bind `dreimal` strictly to `127.0.0.1` and terminate TLS at a reverse proxy (for example, Tailscale Serve, Caddy, or Nginx):

```bash
tailscale serve --bg --https=18820 http://127.0.0.1:18820
```

Reverse proxy requirements:
- Forward `X-Forwarded-Proto: https` so `dreimal` sets the hardened `__Host-threema_session` cookie with `Secure`.
- Support HTTP/1.1 WebSocket upgrades for `/v1/events` and `/v1/dictation`.

---

## 7. Optional Voice Dictation (ElevenLabs Scribe v2/v3 & OpenAI-Compatible)

- **ElevenLabs Scribe v2 & v3 Live:** Store your ElevenLabs API key in a `0600` file referenced by `dictation.providers.elevenlabs.apiKeyFile`. `SttRegistry` automatically registers both `elevenlabs` (`scribe_v2_realtime`) and `elevenlabs-v3` (`scribe_v3_live`, with `multilang_mode` on `auto` language and up to 1,000 keyterms) with independent circuit breakers, allowing instant switching in WebGUI Settings (or setting `"defaultProvider": "elevenlabs-v3"`).
- **Generic OpenAI-Compatible Batch Providers (`POST <baseUrl>/audio/transcriptions`):** Add entries under `dictation.providers.openaiCompatible`. Built-in presets (`groq`, `deepinfra`, `openai`, `fireworks`, `mistral`) supply default `baseUrl`, `model`, and `label`, or point at any custom `https://` endpoint or local loopback Whisper server (`http://127.0.0.1:<port>/v1`, API key optional):

```json
"providers": {
  "elevenlabs": {
    "apiKeyFile": "/home/<user>/.config/dreimal/elevenlabs.key"
  },
  "openaiCompatible": [
    {
      "id": "groq",
      "preset": "groq",
      "apiKeyFile": "/home/<user>/.config/dreimal/stt-groq.key"
    },
    {
      "id": "local-whisper",
      "label": "Local Whisper",
      "baseUrl": "http://127.0.0.1:8000/v1",
      "model": "whisper-large-v3-turbo"
    }
  ]
}
```

- Verify readiness via `GET /v1/dictation/status` (using a `webgui` token) — no secret is ever returned.

---

## 8. Optional Text & Reply Prediction (Off by Default)

Prediction is **opt-in and completely disabled by default** on both the daemon (`predict.enabled !== true`) and the WebGUI (`wordPredictEnabled: false`). When disabled, all `/v1/predict/*` endpoints immediately return `{ disabled: true }` without probing local servers or making external API calls.

Dreimal separates prediction into **two distinct modes**:

1. **While-Typing Word & Sentence Completion:**
   - *Browser-only (no server config needed):* Enabling **Textvervollständigung** in WebGUI Settings activates the built-in client-side WASM n-gram engine (DE+EN prior + personal outbound message learning, 0 ms, offline).
   - *Server-assisted (optional):* With `predict.enabled: true`, typing continuations can additionally stream from an OpenAI-compatible fast API (`POST /v1/predict/stream`) or blend with a local loopback `llama-server` on `http://127.0.0.1:18821` (`POST /v1/predict/word` / `POST /v1/predict/stream`).
2. **Empty-Composer Reply Suggestions (Reply Chips):**
   - Generates up to **3 distinct reply alternatives** when opening a chat with an incoming message and an empty composer (`POST /v1/predict`).
   - Always requires a server-side backend (`predict.enabled: true`).

### Enabling Server-Side Prediction

**Option A — Any OpenAI-compatible LLM API (powers both Reply Chips and while-typing streaming):**

Any provider offering an OpenAI-compatible `/chat/completions` endpoint works (as long as you have an API key and endpoint URL; non-thinking / low-latency models work best — in practice, **Fireworks `deepseek-v4p1-flash-1017-ultrafast`** delivered the best combination of ~250–400 ms latency and natural chat quality).

Create a `0600` key file (for example `~/.config/dreimal/predict.key`) and add a `predict` block to `~/.config/dreimal/<profile>.json`:

```json
"predict": {
  "enabled": true,
  "baseUrl": "https://api.fireworks.ai/inference/v1",
  "model": "accounts/fireworks/routers/deepseek-v4p1-flash-1017-ultrafast",
  "apiKeyFile": "/home/<user>/.config/dreimal/predict.key",
  "reasoningEffort": "none",
  "timeoutMs": 4500
}
```

**Option B — Local loopback `llama-server` (`http://127.0.0.1:18821`, no cloud API):**

Start a local `llama-server` bound to `127.0.0.1:18821` and opt in via:

```json
"predict": {
  "enabled": true
}
```

Restart the daemon (`systemctl --user restart dreimal@<profile>.service`), then enable **Settings → Eingabe & Diktat → Textvervollständigung → Ein** in the WebGUI.

Verify server status (no secret is returned):

```bash
curl -sS -H "Authorization: Bearer $(cat ~/.config/dreimal/webgui.token)" \
  http://127.0.0.1:18820/v1/predict/status | jq .
```

To disable server-side prediction again, set `"enabled": false` (or remove the `predict` block) and restart the daemon; switch **Textvervollständigung** to **Aus** in WebGUI Settings to also disable the local browser WASM engine.

---

## 9. Backup, Recovery & Crash Behavior

- **What to back up:** `~/.config/dreimal/` (configs, `.pass` files, STT keys) and `~/.local/share/dreimal/<profile>/` (`keystorage.bin`, `threema.sqlite`, media blobs, `core-meta.sqlite`).
- **SQLite live backup:** Avoid raw file copies of open WAL databases while the daemon is writing — stop the unit briefly or use SQLite's online backup API.
- **Post-crash idempotency recovery:** On startup, `CoreMetaStore.recoverInFlight()` promotes any `reserved` rows in `outbound_idempotency` to `unknown`. Retrying the same `Idempotency-Key` returns `409 IN_FLIGHT_OR_UNKNOWN` instead of risking a duplicate send; inspect the conversation via `GET /v1/conversations/:chatId/messages` and issue a fresh key only if the message was not sent.

---

## 10. Testing & Verification

```bash
# TypeScript typecheck
pnpm run typecheck

# Core daemon, API, security, theme contrast & UI tests
pnpm test

# OpenClaw channel plugin tests
node --test packages/openclaw-dreimal/test/plugin.test.ts

# Windows desktop client Rust unit tests
cd desktop/src-tauri && cargo test --lib
```
