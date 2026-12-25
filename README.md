# Quire

Quire ist eine eigenständige Schreibumgebung für Typst: Projektbaum | Editor | PDF in einem Fenster, mit eingebettetem
Typst-Compiler (Live-Kompilieren, Vorwärts- und Rückwärtssuche).

Der Name kommt aus dem Buchbinden: ein *quire* ist eine Lage gefalteter Bogen, aus denen ein Buch
entsteht.

- `crates/quire-core`: Projekt-World, Kompilieren, PDF-Export, gemeinsame Vertragstypen
- `crates/quire-sync`: Editor ⇄ PDF-Sprünge
- `crates/quire-ide`: Autovervollständigung
- `crates/quire-project`: Dateibaum, Watcher, Suchen/Ersetzen
- `crates/quire-server`: Web-App, Konten, Projekte und Live-Bearbeitung mit Yjs
- `crates/quire-history`: Verlauf in einem eigenen Git-Repository (`.quire/history.git`)
- `src-tauri`: Tauri-Shell (Commands/Events)
- `frontend`: TypeScript-Oberfläche (CodeMirror 6, PDF.js)

Entwickeln: `npm install`, dann `npm run tauri dev` (App) oder `npm run dev:mock` (nur UI im Browser).

## Download

| System | Download | Voraussetzungen |
|---|---|---|
| **macOS** | [Quire-macos-universal.dmg](https://github.com/d-seidler/quire/releases/latest/download/Quire-macos-universal.dmg) | macOS 11 oder neuer, Apple Silicon oder Intel |
| **Windows** | [Quire-windows-x64-setup.exe](https://github.com/d-seidler/quire/releases/latest/download/Quire-windows-x64-setup.exe) · [ohne Installation (ZIP)](https://github.com/d-seidler/quire/releases/latest/download/Quire-windows-x64-portable.zip) | Windows 10 oder 11, 64 Bit, WebView2 |
| **Linux** | [Quire-linux-x64.AppImage](https://github.com/d-seidler/quire/releases/latest/download/Quire-linux-x64.AppImage) · [.deb](https://github.com/d-seidler/quire/releases/latest/download/Quire-linux-x64.deb) | x86-64, glibc 2.35 oder neuer (Ubuntu 22.04+, Debian 12+), WebKitGTK 4.1 |

Die Links zeigen immer auf das neueste Release; ältere Versionen und Release-Texte stehen auf der
[Release-Seite](https://github.com/d-seidler/quire/releases), die Änderungen in
[CHANGELOG.md](CHANGELOG.md). Für den Verlauf muss Git installiert sein.

- **macOS:** DMG öffnen, Quire nach „Programme“ ziehen. Die App ist ad-hoc signiert, nicht
  notarisiert: beim ersten Start Rechtsklick → „Öffnen“, oder
  `xattr -dr com.apple.quarantine /Applications/Quire.app`.
- **Windows:** Installationsprogramm starten oder ZIP entpacken und `Quire.exe` starten. Warnt
  SmartScreen: „Weitere Informationen“ → „Trotzdem ausführen“ (nicht signiert).
- **Linux:** `chmod +x Quire-linux-x64.AppImage` und starten, oder `sudo apt install ./Quire-linux-x64.deb`.

Ein Projekt direkt öffnen: `open -a Quire --args <projektordner>` (macOS) bzw. `quire <projektordner>`.

## Paket bauen

Lokal (für das eigene System):

```bash
npm run tauri build
```

Ergebnis unter macOS in `target/release/bundle/`: `macos/Quire.app` und `dmg/Quire_<version>_aarch64.dmg`
(nur für die eigene Architektur).

Releases für alle drei Systeme baut GitHub Actions (`.github/workflows/release.yml`): Version in
`Cargo.toml`, `src-tauri/tauri.conf.json` und `package.json` erhöhen, einen Abschnitt in
`CHANGELOG.md` ergänzen, dann

```bash
git tag v0.1.0 && git push origin v0.1.0
```

Der Workflow baut macOS (universal, DMG), Windows (Installationsprogramm und ZIP) und Linux
(AppImage und .deb) und legt ein Release mit dem neuesten Changelog-Abschnitt an. Das CI
(`.github/workflows/ci.yml`) prüft Pushes auf `main` unter Linux; macOS und Windows auf
Anforderung im Actions-Tab (CI → Run workflow → Systeme wählen).

## Zusammenarbeit und Review

In der Web-App bearbeiten mehrere Personen ein Projekt gleichzeitig. Typst kompiliert im Browser. Über **Teilen** vergibt der Eigentümer Rollen. Kommentare und Vorschläge stehen am Textrand. Zum Projekt gehören Chat und Verlauf. Die Desktop-App öffnet lokale Ordner und nach Anmeldung mit einem Zugangstoken auch Serverprojekte. [Anleitung auf Deutsch](docs/zusammenarbeit.md) · [English guide](docs/collaboration.md)

## Web-App selbst hosten

Die Anleitung beschreibt Einrichtung, Sicherung und Updates für Linux mit Docker Compose und macOS mit launchd. [Hosting](docs/hosting.md)

## Mit Claude zusammenarbeiten (MCP)

Die Desktop-App registriert ihre MCP-Werkzeuge bei Claude Code und Claude Desktop. Starte Claude nach dem ersten Start von Quire neu. Claude kann Dateien lesen, kompilieren, Diagnosen prüfen und Änderungen vorschlagen. Dieselben Werkzeuge funktionieren in lokalen und auf dem Desktop geöffneten Serverprojekten. Im Serverprojekt sehen alle Änderungen live als Vorschläge von „Claude (KI)“. Die Web-App selbst enthält keine KI. [Details zur Zusammenarbeit](docs/zusammenarbeit.md)
