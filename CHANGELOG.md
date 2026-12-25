# Changelog

Alle sichtbaren Änderungen stehen hier, die neueste Version oben. Der Release-Workflow
(`.github/workflows/release.yml`) nimmt den obersten Abschnitt als Release-Text; neue Einträge
also unter einer neuen Überschrift `## <version> (<datum>)` ergänzen, bevor ein Tag gesetzt wird.

## 0.1.2 (2026-12-25)

### Entfernt

- **Hilfe:** Der Abschnitt „Dieser Bericht“ beschrieb eine einzelne Berichtsvorlage und fehlt in der öffentlichen Version.

## 0.1.1 (2026-12-25)

### Neu

- **Web-App:** `quire-server` liefert die Web-App aus und verwaltet Konten und Projektrollen mit PostgreSQL. Typst kompiliert im Browser mit WebAssembly. Mehrere Personen bearbeiten ein Projekt live mit Yjs.
- **Review:** Karten am Textrand bündeln Kommentare, Antworten und @Erwähnungen. Eine Übersicht zeigt offene und erledigte Diskussionen im Projekt. Die Änderungsverfolgung lässt sich für alle oder pro Person einstellen.
- **Oberfläche:** Neu gestaltet nach dem Vorbild von Overleaf: dunkle Kopfzeile und Symbolleiste, Projektname in der Mitte, Ansichten (Editor, beides, PDF) oben rechts, eine Leiste über dem PDF mit Logs, Download und Zoom (kompiliert wird bei jeder Änderung von selbst, ⌘S wiederholt es), Gliederung unter dem Dateibaum, aufgeräumte Review-Spalte. Hell und dunkel.
- **Formatierungsleiste:** Knöpfe über dem Text für Überschriften, Fett, Kursiv, Code, Listen, Formeln, Links, Verweise, Abbildungen und Tabellen. Sie zeigen an, was am Cursor gilt, und nehmen die Formatierung auch wieder weg; mit Änderungsverfolgung werden daraus Vorschläge.
- **Hochladen:** Bilder und andere Dateien kommen über den Knopf in der Dateileiste, das Kontextmenü eines Ordners oder per Drag-and-drop in ein Serverprojekt, auch ganze Ordner. Vor dem Ersetzen vorhandener Dateien fragt Quire nach.
- **Projektarbeit:** Chat, Benachrichtigungen und Verlauf pro Projekt mit Sicherungen, Vergleich und Wiederherstellung einzelner Dateien.
- **Desktop:** Anmeldung am Server per Zugangstoken. Die MCP-Werkzeuge funktionieren auch in geöffneten Serverprojekten. Alle sehen Änderungen von „Claude (KI)“ live als Vorschläge.
- **Betrieb:** Docker Compose auf Linux oder launchd auf macOS, öffentlicher HTTPS-Zugang über Tailscale Funnel oder im Intranet mit HTTPS über Caddy (eigenes oder vorhandenes Zertifikat). [Hosting](docs/hosting.md) · [Sicherheitsprüfung](docs/security-review.md)
- **Sprache:** Deutsche und englische Oberfläche, im Konto umschaltbar.
- **Sicherheit:** Der Server setzt die Rollen beim Review selbst durch (Kommentieren heißt nur Vorschläge und Kommentare) und prüft die Autoren. Zugangstokens laufen ab (30, 90 oder 365 Tage) und gelten nicht für die Verwaltung. Anmeldung und Registrierung sind ratenbegrenzt, `/metrics` braucht ein Admin-Konto oder `QUIRE_METRICS_TOKEN`.

### Entfernt

- Der Einprojektserver `quire-collab-server` und der Desktop-Modus Lokal/Cloud entfallen. Eigentümer übernehmen Projektordner einschließlich `.quire/` mit `quire-server import <folder> --owner <email>`. [Umstieg](docs/zusammenarbeit.md)

## 0.1.0 (2026-12-04)

Erste Version: eine eigenständige Schreibumgebung für Typst mit Projektbaum, Editor und PDF in
einem Fenster, jetzt als Paket für macOS (universal), Windows und Linux.

### Neu
- **Typst eingebaut:** Live-Kompilieren beim Tippen mit Typst 0.15, Fehler und Warnungen im
  Editor, PDF-Export (⌘E/Strg+E) mit atomarem Schreiben.
- **Editor und PDF verbunden:** Doppelklick ins PDF oder „← Zur Quelle“ springt in den
  Quelltext, „Zum PDF →“ (⌘J) zur Stelle im PDF; die Seitenzahl ist ein Eingabefeld zum
  Springen; PDF-Links funktionieren im Viewer.
- **Projektbaum:** Dateien anlegen, umbenennen, in den Papierkorb legen, ausblenden; Hauptdatei
  über das Kontextmenü; Vorschau für PNG, JPG, SVG und PDF beim Anklicken.
- **Autovervollständigung** für Typst und für Bild- und PDF-Pfade in `image("…")` mit kleiner
  Vorschau; Typst-Hilfe für LaTeX-Nutzer (F1).
- **Review wie in Overleaf:** Vorschlagsmodus (⌘⇧E), Kommentare (⌘⌥M), Review-Panel mit allen
  Vorschlägen und Kommentaren der Datei.
- **Verlauf:** automatische Sicherung nach 2 Minuten Ruhe, benannte Versionen, Vergleich,
  Wiederherstellen (in `.quire/history.git`, braucht Git).
- **Zusammenarbeit:** lokal ohne Server oder über `quire-server` auf einem eigenen Gerät mit
  Einladungslinks, Anwesenheit und fremden Cursorn.
- **Andockbare Fenster:** Projektbaum, Editor, PDF und Review lassen sich frei anordnen,
  ein- und ausblenden.
- **Claude über MCP:** Quire trägt sich selbst bei Claude Code und Claude Desktop ein; Claude
  liest Dateien, Diagnosen und Seiten und schlägt Änderungen vor, die als Vorschläge von
  „Claude (KI)“ im Review erscheinen.
