# openclaw-dreimal

OpenClaw channel plugin (`id: "dreimal"`) backed by isolated local [`dreimal`](../../README.md) daemons.

All Threema 2.0 cryptography, SQLCipher storage, and TLS SPKI pinning remain inside `dreimal`. This plugin talks exclusively to the daemon's local HTTP + WebSocket `/v1/events` API over loopback.

---

## Operating Modes

| Mode | Target Daemon | Daemon Token Scope | Typical Use Case |
|---|---|---|---|
| **Mode B (`bot`)** | Dedicated bot profile (e.g., `dreimal@bot` on port `18822`) | `bot` | Agent has its own Threema ID, appears as a real contact, and can join allowlisted groups physically isolated from private chats. |
| **Mode A (`assist`)** | Personal profile (e.g., `dreimal@personal` on port `18820`) | `assist` | Strictly allowlisted read/send assistance on a personal Threema account (with `autoReply: false` by default in `assist` mode). |

---

## Capabilities

- **Chat types:** Direct messages (`direct`) and groups (`group`)
- **Outbound:** Text messages (with quote/reply support via `replyToId`), files & images (`sendMedia`, local path or HTTP(S) URL), automatic chunking (`textChunkLimit`, default `3500` chars), and deterministic `Idempotency-Key` headers (`oc:<deliveryQueueId>:<partIndex>` / `oc-reply:<msgId>:<partIndex>`).
- **Inbound:** Live-tail WebSocket subscriber (`WS /v1/events?afterSeq=<health.lastEventSeq>` so historical backlog is never replayed as fresh turns), deduplicated by `<chatId>:<messageId>`, with exponential reconnect backoff (`1 s` → `30 s`).
- **Markdown-to-Threema Formatting (`src/markdown-to-threema.ts`):** Converts standard Markdown to official Threema markup (`*bold*`, `_italic_`, `~strikethrough~`) while preserving native Threema `*bold*` and stripping/converting unsupported syntax (fenced/inline backticks, `#` headings, pipe tables → bullet lines, links `[label](url)` → `label (url)`, horizontal rules) while protecting bare URLs from mangling.

---

## Configuration (`openclaw.json`)

Schema defined in [`openclaw.plugin.json`](openclaw.plugin.json). Compatible with OpenClaw `>= 2026.12.7`.

### Multi-Account Example (Mode B Bot + Mode A Assist)

```json5
{
  channels: {
    "dreimal": {
      enabled: true,
      defaultAccount: "bot",
      accounts: {
        bot: {
          enabled: true,
          name: "Assistant",
          baseUrl: "http://127.0.0.1:18822",
          tokenFile: "~/.config/dreimal/bot.token",
          mode: "bot",
          dmPolicy: "allowlist",
          allowFrom: ["contact:ABCD1234"],
          groupPolicy: "allowlist",
          groupAllowFrom: ["group:ABCD1234:0123456789abcdef"],
          requireMention: true,
          mentionPatterns: ["@assistant", "assistant"],
          autoReply: true,
          markReadOnInbound: true,
          textChunkLimit: 3500,
          formatting: "threema"
        },
        personal: {
          enabled: true,
          name: "Personal Assist",
          baseUrl: "http://127.0.0.1:18820",
          tokenFile: "~/.config/dreimal/personal-assist.token",
          mode: "assist",
          dmPolicy: "allowlist",
          allowFrom: ["contact:EFGH5678"],
          groupPolicy: "disabled",
          autoReply: false,
          formatting: "threema"
        }
      }
    }
  }
}
```

### Configuration Fields

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | `boolean` | `true` | Enable channel or specific account. |
| `defaultAccount` | `string` | First sorted account (or `"default"`) | Default account ID when none is specified. |
| `baseUrl` | `string` | — | Loopback URL of the target `dreimal` daemon (e.g., `http://127.0.0.1:18822`). |
| `tokenFile` / `token` | `string` | — | Path to a `0600` file holding the scoped Bearer token (preferred) or inline token string. |
| `mode` | `"bot" \| "assist"` | `"bot"` | Determines default `autoReply` (`true` for `bot`, `false` for `assist`). |
| `dmPolicy` | `"allowlist" \| "open" \| "disabled"` | `"allowlist"` | Inbound DM access policy. |
| `allowFrom` | `string[]` | `[]` | Allowed Threema IDs / canonical `chatId`s (or `"*"`). Raw 8-char IDs are normalized to `contact:<UPPER>`. |
| `groupPolicy` | `"allowlist" \| "open" \| "disabled"` | `"allowlist"` | Inbound group access policy. |
| `groupAllowFrom` | `string[]` | `[]` | Allowed canonical group `chatId`s (or `"*"`). |
| `requireMention` | `boolean` | `true` | Require mention match in groups before triggering an agent turn. |
| `mentionPatterns` | `string[]` | `["@<name>", "<name>"]` | Substrings or `/regex/` patterns treated as mentions. |
| `autoReply` | `boolean` | `mode === "bot"` | Whether inbound messages dispatch agent turns. |
| `markReadOnInbound` | `boolean` | `true` | Call `POST /v1/conversations/:chatId/read` on accepted inbound messages. |
| `textChunkLimit` | `integer` (`200..16000`) | `3500` | Max characters per outgoing Threema message chunk. |
| `formatting` | `"threema" \| "plain"` | `"threema"` | Convert Markdown to Threema markup (`*bold*`, `_italic_`, `~strike~`) or plain text. |

---

## Target Normalization

`normalizeThreemaTarget()` accepts:
- Canonical `chatId`s (`contact:ABCD1234`, `group:ABCD1234:0123456789abcdef`, `group:uid:123`, `conv:42`)
- Prefixed targets (`dreimal:contact:ABCD1234`, `threema:ABCD1234`)
- Raw 8-character Threema IDs (`abcd1234` → `contact:ABCD1234`)

---

## Testing

```bash
node --test packages/openclaw-dreimal/test/plugin.test.ts
```
