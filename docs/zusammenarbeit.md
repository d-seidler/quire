# Gemeinsam an einem Projekt arbeiten

[English](collaboration.md)

## Konto und Projektübersicht

Öffne den Konto-Einladungslink deiner Administration. Gib unter **Konto anlegen** deinen Namen, deine E-Mail-Adresse und ein Passwort ein. Mit **Anmelden** kommst du zur Projektübersicht. Unter **Konto → Profil → Sprache** wählst du Deutsch oder Englisch für dein Konto.

Mit **Neues Projekt** legst du ein Projekt an. Mit **ZIP hochladen** übernimmst du einen vorhandenen Projektordner als ZIP. Unter **Eigene** und **Mit mir geteilt** findest du deine Projekte. Wähle **Öffnen** zum Arbeiten oder **ZIP herunterladen** für eine Kopie. Als Eigentümer kannst du ein Projekt **Umbenennen** oder **Löschen**. Beim Löschen verlieren alle Mitglieder den Zugriff.

## Ein Projekt teilen

| Rolle unter **Teilen** | Was du tun kannst |
|---|---|
| Lesen | Dateien und PDF ansehen. |
| Kommentieren | Zusätzlich kommentieren, antworten und Textänderungen vorschlagen. |
| Bearbeiten | Zusätzlich Text und Dateien bearbeiten, Vorschläge annehmen oder ablehnen und Kommentare erledigen. |
| Besitzer (Eigentümer) | Zusätzlich Mitglieder, Einladungen und Projektbesitz verwalten und das Projekt löschen. |

Öffne als Eigentümer **Teilen → Person hinzufügen**. Gib die E-Mail-Adresse eines bestehenden Kontos ein, wähle die Rolle und dann **Hinzufügen**. Unter **Mitglieder** kannst du Rollen ändern oder Personen entfernen.

Für eine Einladung per Link wähle **Neuer Einladungslink**. Lege Rolle und Gültigkeit fest. Optional kannst du den Link an eine E-Mail-Adresse binden oder die Zahl der Nutzungen begrenzen. Wähle **Link erstellen** und sofort **Link kopieren**. Wer den Link öffnet, sieht Projekt und Rolle und wählt **Beitreten**. Offene Links kannst du unter **Einladungslinks** widerrufen.

## Schreiben und prüfen

Die Symbolleiste links öffnet **Dateien**, **Suche**, **Chat** und **Hilfe**. Unter dem Dateibaum steht die **Gliederung** des Dokuments; ein Klick springt zur Überschrift. Das Haus oben links führt zurück zur Projektübersicht. Bilder und andere Dateien lädst du mit dem Pfeil über dem Dateibaum hoch oder ziehst sie (auch ganze Ordner) auf den Baum oder einen Ordner darin; dafür brauchst du mindestens die Rolle „Bearbeiten“. Standardgrenzen: 100 MB je Datei, 200 MB auf einmal, 500 MB je Projekt; Dateien über 50 MB kann Typst im Browser nicht einbinden. Wähle im Dateibaum eine Quelldatei. Alle Beteiligten sehen die Bearbeitung live. Neben dem Editor stehen Review-Karten an den zugehörigen Textstellen. Der Browser kompiliert Typst mit WebAssembly. Die drei Symbole oben rechts schalten zwischen **Editor**, **Beides** (Editor und PDF nebeneinander) und **PDF** um. Das PDF folgt jeder Änderung von selbst; ⌘S kompiliert bei Bedarf noch einmal. Über dem PDF liegen Logs, PDF-Download, Zoom und Seitenzahl. Die Leiste über dem Text setzt Überschriften, Fett, Kursiv, Listen und Formeln und fügt Links, Verweise, Abbildungen und Tabellen ein; mit Tab springst du durch die auszufüllenden Stellen. In schmalen Fenstern zeigt sie weniger Knöpfe.

- Markiere Text und öffne das Kommentarfeld an der Auswahl. Schreibe deinen Hinweis und wähle **Kommentieren**. Mit **Antworten** setzt du die Diskussion an derselben Stelle fort. Tippe `@` und wähle ein Mitglied, um es zu erwähnen.
- Mit Bearbeitungsrecht schließt du die Diskussion über **Erledigt**. Unter **Erledigte Kommentare** findest du sie später und kannst **Wieder öffnen** wählen.
- Unter **Änderungen verfolgen** können Eigentümer und Bearbeitende die Nachverfolgung **Für alle** oder für einzelne Personen einstellen. **wie alle** übernimmt die gemeinsame Einstellung. Bei **Kommentieren** werden Textänderungen immer zu Vorschlägen. Prüfe jede Karte und wähle mit Bearbeitungsrecht **Annehmen** oder **Ablehnen**.
- Im **Review** zeigt **Datei** die aktuelle Datei. **Übersicht** listet Diskussionen im ganzen Projekt. Wähle **Offen**, **Erledigt** oder **Alle** und öffne einen Eintrag, um zur Textstelle zu springen.

## Chat, Benachrichtigungen und Verlauf

Öffne **Chat** für Nachrichten an das ganze Projekt. Mit **Senden** verschickst du die Nachricht, mit Umschalt+Enter beginnst du eine neue Zeile. Die Glocke **Benachrichtigungen** zeigt Erwähnungen, Antworten und Projektfreigaben. **Alle als gelesen markieren** setzt den Ungelesen-Status zurück.

Öffne **Verlauf**, gib eine **Sicherungsnachricht** ein und wähle **Jetzt sichern**. Wähle eine Version, um die geänderten Dateien zu sehen. **Mit aktuellem Stand vergleichen** zeigt die Unterschiede zum heutigen Arbeitsstand. Um eine einzelne Datei zurückzuholen, öffne ihren Vergleich, wähle **Diesen Stand wiederherstellen** und bestätige den Dateinamen. Quire sichert vorher den aktuellen Stand.

## Desktop-App und Claude

Lokal öffnest du den Projektordner direkt. Behalte den versteckten Ordner `.quire/` mit den lokalen Projektdaten und dem Verlauf. Für ein Serverprojekt erstelle in der Web-App unter **Konto → Zugangstokens** ein Token und kopiere es sofort. Wähle in der Desktop-App **Mit Quire-Server verbinden …** und gib Serveradresse und Token ein. Über **Serverprojekte öffnen …** wählst du dein Projekt.

Claude Code kann über den MCP-Server der Desktop-App das geöffnete Projekt lesen, kompilieren und Änderungen vorschlagen. Für lokale und Serverprojekte stehen dieselben Werkzeuge bereit. Im Serverprojekt sehen alle Vorschläge von „Claude (KI)“ live im Review. Die Web-App selbst enthält keine KI.

## Umstieg vom alten Cloud-Modus

Der Einprojektserver `quire-collab-server` und der Schalter Lokal/Cloud entfallen. Richte den neuen Server und das Konto des Eigentümers ein. Importiere als Eigentümer den vollständigen Projektordner einschließlich `.quire/`. Ersetze die Platzhalter durch Ordnerpfad und Konto-Adresse.

```sh
quire-server import <folder> --owner <email>
```

Teile das importierte Projekt neu. Die anderen öffnen es über ihr Konto in der Web-App oder melden sich in der Desktop-App am Server an. [Server einrichten](hosting.md)
