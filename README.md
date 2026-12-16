<div align="center">

<img src="web/icon-192.png" alt="Dreimal" width="76" height="76">

# Dreimal

**Selbstgehostete Web- und Mobil-Oberfläche, Windows-Desktop-Client und API-Daemon für Threema 2.0.**

**Deutsch** · [English](README.en.md)

[![CI](https://github.com/digitalfrost84/dreimal/actions/workflows/ci.yml/badge.svg)](https://github.com/digitalfrost84/dreimal/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A5%2024-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri%20v2-24C8DB?logo=tauri&logoColor=white)](desktop/README.md)
[![Web-App](https://img.shields.io/badge/Web--App-PC%20%26%20Mobil-111111)](docs/WEBGUI.md)
[![Lizenz](https://img.shields.io/badge/Lizenz-PolyForm%20Noncommercial%201.0-blue)](LICENSE)

[Grundsatz](#grundsatz) · [Ansichten](#ansichten) · [Betriebsarten](#betriebsarten) · [Inbetriebnahme](#inbetriebnahme) · [Dokumentation](#dokumentation)

*Eigenständiges Gemeinschaftsprojekt — unabhängig von der Threema GmbH.*

</div>

---

## Grundsatz

Ein Messenger begleitet den Tag; umso weniger darf er sich aufdrängen. Dreimal trennt deshalb streng zwischen dem, was vertraulich bleibt, und dem, was auf dem Bildschirm erscheint: Jede Threema-ID läuft abgesondert als eigener Node.js-24-Daemon auf eigener Hardware. Schlüssel und verschlüsselte Datenbank verbleiben dauerhaft auf der Platte und gelangen nie in einen Browser.

Die Oberfläche selbst verzichtet auf Ballast — kein Electron, keine Fremdserver für Schriften oder Emojis, kein App-Store-Zwang. Sie öffnet sich in jedem Browser und lässt sich auf Android wie iOS unmittelbar auf den Startbildschirm legen. Im Betrieb bietet sie den vollen Threema-2.0-Funktionsumfang (Zitate, Reaktionen, nachträgliches Bearbeiten, Weiterleiten, Umfragen, `@mentions`, Sprachnachrichten sowie wahlweises Sprachdiktat). Beim Einfügen von Links entfernt sie Tracking-Parameter selbsttätig und ergänzt auf Wunsch automatisch eine Link-Vorschau aus Titel und Kurzbeschreibung direkt als Text in der Nachricht — inklusive Kapitel- und Untertitel-Kontext bei YouTube-Zeitstempeln sowie X-Beiträgen. Optional (standardmäßig komplett ausgeschaltet) stehen zudem zwei getrennte Vorhersage-Arten bereit: Wort-/Satzvervollständigung beim Tippen (lokal per Browser-WASM oder mit Server-LLM) sowie bis zu drei kontextbezogene Antwort-Chips im leeren Eingabefeld ([Einrichtung](docs/WEBGUI.md#5-optional-text--reply-prediction-off-by-default)).

Besonderes Augenmerk gilt der Lesbarkeit: 11 Hell- und Dunkel-Themes (darunter eine hochkontrastige Fassung für direktes Sonnenlicht) und 18 lokal eingebundene Schriften wahren über alle Schnitte hinweg ein ruhiges, ausgeglichenes Schriftbild — auch im Dark Mode. Gestaltung und Schriftart gleichen sich selbsttätig zwischen allen Geräten ab; allein die Schriftgröße bleibt an das jeweilige Gerät gebunden.

---

## Ansichten

| Web-Oberfläche — Threema Dunkel | Web-Oberfläche — Nord Hell |
|---|---|
| ![WebGUI Threema Dark](docs/screenshots/webgui-threema-dark.png) | ![WebGUI Nord Light](docs/screenshots/webgui-nord-light.png) |

| 11 synchronisierte Themes (Hell & Dunkel) | 18 lokal eingebundene Schriften |
|---|---|
| ![Settings Themes](docs/screenshots/settings-themes.png) | ![Settings Fonts](docs/screenshots/settings-fonts.png) |

Weitere Ansichten — sämtliche Themes, Schriften, Diktat-Einstellungen sowie die Mobil-Darstellung — enthält [docs/WEBGUI.md](docs/WEBGUI.md).

---

## Betriebsarten

Dreimal arbeitet für sich allein; weder Windows noch OpenClaw sind Voraussetzung.

| Betriebsart | Einsatzbereich | Ausführung |
|---|---|---|
| **1. Eigener Server (empfohlen)** | Dauerbetrieb für **PC, Android und iOS** | Ein Linux-Host oder VPS betreibt den Daemon hinter HTTPS ([docs/OPERATIONS.md](docs/OPERATIONS.md)). Der Zugriff erfolgt im Browser oder als Web-App direkt vom Startbildschirm. |
| **2. Windows-Desktop-Client** | Systemeigener Windows-Client im Tray (~5–15 MB RAM im Leerlauf) | Der fertige **Remote Thin Client** aus den [GitHub-Releases](https://github.com/digitalfrost84/dreimal/releases) verbindet sich mit Betriebsart 1 und liefert native Windows-Benachrichtigungen. Wer gänzlich ohne Server auskommen will, baut den **Local-Modus (All-in-One)** mit eigenem Threema-2.0-Runtime-Bundle selbst ([desktop/README.md](desktop/README.md)). |
| **3. OpenClaw-Anbindung (optional)** | Anbindung eines Bots oder einer assistierenden Instanz | Das beiliegende Plugin [`packages/openclaw-dreimal`](packages/openclaw-dreimal/README.md) bindet Betriebsart 1 entweder mit eigener `bot`-ID oder streng eingegrenztem `assist`-Zugriff an OpenClaw an. |

---

## Inbetriebnahme

Vorausgesetzt werden Node.js ≥ 24, `pnpm` sowie ein eigenes Threema-2.0-Runtime-Bundle unter `~/.local/lib/dreimal/runtime/`. Da Threema-Binaries hier nicht weiterverteilt werden, entsteht dieses Bundle einmalig aus dem offiziellen `threema-desktop`; die genaue Befehlsfolge steht in [docs/OPERATIONS.md](docs/OPERATIONS.md#0-building-the-threema-20-runtime-bundle-first-time-setup).

```bash
git clone https://github.com/digitalfrost84/dreimal.git
cd dreimal
pnpm install
```

1. **Konfiguration und Schlüsselmaterial (`0600`) anlegen:**
   ```bash
   pnpm run init
   ```
   Der Aufruf erzeugt `~/.config/dreimal/personal.json`, das Datenbank-Passwort (`personal.pass`) sowie das Anmelde-Token (`personal.webgui.token`).
2. **Gerät als Threema-2.0-Begleiter koppeln:**
   ```bash
   node src/pair.ts --config ~/.config/dreimal/personal.json
   ```
3. **Daemon starten:**
   ```bash
   pnpm start -- --config ~/.config/dreimal/personal.json
   ```
4. Im Browser `http://127.0.0.1:18820/` aufrufen und mit dem Token aus `~/.config/dreimal/personal.webgui.token` anmelden. Für Mobil-Installation und Mikrofon-Diktat wird der Daemon hinter HTTPS betrieben — Einzelheiten dazu in [docs/OPERATIONS.md](docs/OPERATIONS.md).

---

## Dokumentation

Weiterführende Unterlagen sind nach Sachgebieten getrennt *(derzeit auf Englisch)*:

| Dokument | Gegenstand |
|---|---|
| **[Web-Oberfläche, Themes, Schriften & Diktat](docs/WEBGUI.md)** | Vollständige Galerie, alle 11 Themes und 18 Schriften, Typografie im Dark Mode, automatische Link-Vorschauen, Link-Bereinigung, Sprachdiktat sowie optionale Text- & Antwort-Vorhersage (standardmäßig aus) |
| **[Architektur & Sicherheitsmodell](docs/ARCHITECTURE.md)** | System-Übersicht, Isolationsgrenzen, TLS-SPKI-Pinning, Idempotenz, Token-Scopes, Browser-Härtung und Projektstruktur |
| **[Konfiguration & Betrieb](docs/OPERATIONS.md)** | Erstmaliger Bau des Runtime-Bundles, Konfigurationsschema, `0600`-Rechte, `systemd`, HTTPS-Proxy, STT-Anbieter, optionale Prediction-Anbindung, Backups und Tests |
| **[HTTP- & WebSocket-API](docs/API.md)** | Token-Scopes, Idempotenz-Vertrag, `/auth/*`- und `/v1/*`-Endpunkte sowie Event-Streams |
| **[Windows-Desktop-Client](desktop/README.md)** | Tauri-v2-Remote- und Local-Betrieb, Tray-Verhalten, Windows Credential Manager und Build-Anleitung |
| **[OpenClaw-Channel-Plugin](packages/openclaw-dreimal/README.md)** | `bot`- und `assist`-Betrieb, `openclaw.json`-Referenz und Nachrichtenformatierung |
| **[Sicherheitshinweise](SECURITY.md)** | Meldung von Sicherheitslücken und Schutzumfang |
| **[Changelog](CHANGELOG.md)** | Versionsverlauf |

---

## Lizenz

Veröffentlicht unter der **[PolyForm Noncommercial License 1.0.0](LICENSE)** (`PolyForm-Noncommercial-1.0.0`) — zur nichtkommerziellen Nutzung, Einsicht, Änderung und Weitergabe freigegeben.

*Hinweise zu Drittkomponenten:* Dieses Repository enthält keine Threema-Binaries; das eigene Threema-2.0-Runtime-Bundle unterliegt der jeweiligen Lizenz des Herstellers. Eingebundene Schriften stehen unter der SIL Open Font License (OFL); die Regeln zur Entfernung von Tracking-Parametern stützen sich auf Braves `clean-urls.json` (MPL-2.0).
