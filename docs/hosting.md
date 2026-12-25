# Quire für zwei Personen hosten

[English](hosting.en.md)

Ein Quire-Prozess liefert die Web-App aus und hält die laufenden Bearbeitungssitzungen. PostgreSQL 17 speichert unter anderem Konten und Berechtigungen. Die Projektdateien und ihr Verlauf liegen separat auf dem Datenträger. Alle folgenden Pfade im Checkout gelten ab dem Repository-Stamm. Einen Host wählen.

## Vor dem Start

Tailscale auf dem Host anmelden, im Tailnet MagicDNS und HTTPS aktivieren und dem Gerät die Funnel-Berechtigung erteilen. Den vollständigen Gerätenamen aus der Tailscale-Geräteansicht übernehmen. Die öffentliche Adresse lautet `https://<machine>.<tailnet>.ts.net`. Funnel macht Quire **im ganzen Internet erreichbar**. Wer nur im Institutsnetz arbeiten will, braucht kein Tailscale: siehe Variante C. Im Institutsnetz die Freigabe mit dem Betreiber klären. PostgreSQL und Quire brauchen lokal freie Ports 5432 und 39500.

## Variante A · Linux mit Docker Compose

Docker Engine mit Compose v2 auf Linux installieren. Der Benutzer braucht Docker-Zugriff. Der Build lädt Rust-, Node- und Debian-Pakete. Im Checkout:

```sh
umask 077
cp -n deploy/.env.example deploy/.env
openssl rand -hex 32
${EDITOR:-vi} deploy/.env
sudo install -d -m 700 -o 39500 -g 39500 /var/lib/quire
mkdir -p deploy/fonts
chmod 755 deploy/fonts
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps
curl -fsS http://127.0.0.1:39500/healthz
```

Den Hexwert in `POSTGRES_PASSWORD` und die öffentliche HTTPS-Adresse in `QUIRE_PUBLIC_URL` eintragen. Das DB-Passwort initialisiert das Volume beim ersten Start. Bei einer späteren Rotation auch das Passwort der PostgreSQL-Rolle ändern. Eigene lesbare TTF-, OTF- oder TTC-Dateien können in `deploy/fonts/` liegen. PostgreSQL veröffentlicht ausschließlich den lokalen Port. Quire verwendet das Hostnetz, damit tailscaled als Loopback-Peer erscheint und die IP-basierten Anmeldelimits die Besucher unterscheiden können. `serve` migriert nach erfolgreicher Datenbankprüfung und vor der ersten HTTP-Anfrage.

## Variante B · Mac mini ohne Docker

Apple Silicon, Xcode Command Line Tools, Homebrew unter `/opt/homebrew`, Rust stable über rustup und Node 22 mit npm verwenden. Für den Build `brew install node@22 cmake` ausführen und `export PATH="/opt/homebrew/opt/node@22/bin:$PATH"` setzen. Der angemeldete Homebrew-Eigentümer benötigt sudo. Der Installer verwendet dessen PostgreSQL-17-Cluster mit lokaler Standardauthentifizierung. Nur vertrauenswürdige lokale Benutzer zulassen. Einen bereits als Login-Dienst gestarteten Cluster vor der Umstellung mit `brew services stop postgresql@17` anhalten.

```sh
bash deploy/macos/install.sh https://machine.tailnet.ts.net
sudo pmset -a sleep 0 disksleep 0 autorestart 1
curl -fsS http://127.0.0.1:39500/healthz
```

Den Gerätenamen im Befehl ersetzen. Mit bereits gebauten Artefakten deren Pfade als zweites und drittes Argument übergeben, etwa `/tmp/build/quire-server /tmp/build/dist-web`. Als Dienstkonto dient standardmäßig der aufrufende Benutzer. Ein bestehendes separates Konto mit `SERVICE_USER=_quire bash deploy/macos/install.sh …` wählen. PostgreSQL läuft als Homebrew-Eigentümer. Die LaunchDaemons starten im Systemkontext. Die TOML-Datei in `/usr/local/etc/quire/quire-server.toml` bleibt bei Folgeinstallationen erhalten. Zusätzliche Schriften gehören nach `/usr/local/quire/fonts`.

Nach macOS-Updates einen Neustart testen, einschließlich Tailscale vor der Benutzeranmeldung. FileVault kann nach Kaltstarts eine lokale Entsperrung verlangen. Status mit `sudo launchctl print system/de.quire.server`, Fehler in `/usr/local/var/log/quire/server.log` prüfen. Zum Entfernen `sudo bash deploy/macos/uninstall.sh` verwenden. `--purge` löscht zusätzlich Projektdateien, Einstellungen, Schriften und Logs. PostgreSQL und Sicherungen bleiben erhalten.

## Variante C · Im Intranet ohne Tailscale

Quire ist dann nur im Institutsnetz (oder per VPN) erreichbar, nicht aus dem Internet. Der Server nimmt Verbindungen direkt auf Port 39500 an, ohne Proxy und ohne HTTPS. Die Adresse lautet `http://<rechner>.<domain>:39500`. Alle müssen genau diese Adresse verwenden: Die Live-Bearbeitung prüft, ob der Browser von der eingetragenen Adresse kommt, und eine IP-Adresse statt des Namens zählt als andere Adresse.

**Linux mit Docker Compose:** wie Variante A, in `deploy/.env` aber:

```sh
QUIRE_PUBLIC_URL=http://quire.example.org:39500
QUIRE_BIND=0.0.0.0:39500
QUIRE_TRUST_PROXY=false
```

Den Port in der Firewall nur für das Institutsnetz öffnen, zum Beispiel `sudo ufw allow from 10.0.0.0/8 to any port 39500 proto tcp` (Netz anpassen).

**Mac mini:** wie Variante B, aber mit der Intranet-Adresse:

```sh
bash deploy/macos/install.sh http://macmini.example.org:39500
```

Der Installer setzt dann `bind = "0.0.0.0:39500"` und `trust_proxy = false`. Beim ersten Start fragt die macOS-Firewall, ob `quire-server` eingehende Verbindungen annehmen darf: zulassen. Eine bestehende Installation lässt sich umstellen, indem man in `/usr/local/etc/quire/quire-server.toml` `bind`, `public_url` und `trust_proxy` anpasst und den Dienst mit `sudo launchctl kickstart -k system/de.quire.server` neu startet.

**Prüfen:** von einem anderen Rechner im Netz `curl http://quire.example.org:39500/healthz`. Das erste Konto wie unten unter „Funnel und erster Zugang“ mit `create-admin` anlegen; den Funnel-Befehl dort überspringen. In der Desktop-App als Server-Adresse dieselbe `http://`-Adresse eintragen.

**Ohne HTTPS** gehen Passwörter, Sitzungscookies und Texte unverschlüsselt durchs Netz. Das ist nur in einem vertrauenswürdigen Netz vertretbar. Der Browser zeigt die Seite als „nicht sicher“ an, und die Kopieren-Knöpfe markieren den Text nur noch (dann Strg-C oder Cmd-C). In einem großen Netz wie dem einer Hochschule besser HTTPS über Caddy verwenden (nächster Absatz).

**Mac mini mit HTTPS im Intranet (Caddy):** Caddy nimmt HTTPS auf Port 443 an und leitet an Quire weiter, das nur lokal lauscht (`bind = "127.0.0.1:39500"`, `trust_proxy = true`). Für einen ersten Test stellt Caddy das Zertifikat mit einer eigenen Zertifizierungsstelle selbst aus:

```sh
CADDY_TLS=internal bash deploy/macos/install.sh https://macmini.example.org
```

Der Installer richtet Caddy über Homebrew als Systemdienst `de.quire.caddy` ein (Konfiguration `/usr/local/etc/quire/Caddyfile`, Log `caddy.log` im Logverzeichnis) und legt das Stammzertifikat nach `/usr/local/quire/caddy-root.crt`. Diese Datei auf jeden Rechner kopieren, der Quire nutzt, und ihr dort vertrauen: auf dem Mac per Doppelklick in den Schlüsselbund „System“ übernehmen und unter „Vertrauen“ „Immer vertrauen“ wählen, oder `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain caddy-root.crt`; unter Windows `certutil -addstore Root caddy-root.crt` als Administrator. Browser und Desktop-App verwenden dann diese Vertrauensstellung. Die macOS-Firewall muss eingehende Verbindungen für `caddy` erlauben (Ports 443 und 80, 80 leitet nur auf HTTPS um). Als Adresse den Rechnernamen verwenden, den alle erreichen; eine IP-Adresse funktioniert auch, dann aber überall genau diese.

Stellt das Rechenzentrum ein Zertifikat für den Rechnernamen aus, entfällt das Verteilen des Stammzertifikats: den Installer mit `CADDY_TLS="/pfad/zertifikat.pem /pfad/schluessel.pem"` erneut ausführen (Zertifikatskette im PEM-Format, Schlüssel ohne Passwort). Eine bestehende `http://`-Installation zuvor in `/usr/local/etc/quire/quire-server.toml` auf `public_url = "https://…"`, `bind = "127.0.0.1:39500"` und `trust_proxy = true` umstellen; der Installer warnt, wenn `bind` nicht passt.

## Funnel und erster Zugang

Auf dem Host `tailscale funnel --bg 39500` ausführen und gegebenenfalls die angezeigte Freigabe bestätigen. `tailscale funnel status` muss die vorgesehene HTTPS-Adresse mit lokalem Ziel zeigen. Öffentliche Funnel-Ports sind 443 (Standard), 8443 und 10000. 39500 ist der interne Zielport. Von außerhalb des Tailnets die öffentliche Adresse mit `/healthz` aufrufen und anschließend die Startseite öffnen.

Für eine Prüfung des Request-Headers vor der ersten Anmeldung einen einzelnen Testaufruf aufzeichnen. Auf Linux `sudo tcpdump -A -s0 -i lo 'tcp dst port 39500'` starten (Mac: `lo0`). Von einem externen Rechner `curl --http1.1 https://machine.tailnet.ts.net/healthz` ausführen. Im lokalen HTTP-Request die erste Adresse in `X-Forwarded-For` mit der öffentlichen IP des Clients vergleichen. Mit Strg-C beenden. Im Regelbetrieb können Mitschnitte Cookies enthalten.

Mit `trust_proxy = true` verwendet Quire die erste Adresse in `X-Forwarded-For` nur bei Loopback-Verbindungen. Läuft der Proxy in einem anderen Container oder auf einem anderen Rechner, dessen genaue IP-Adresse in `trusted_proxies` eintragen (`QUIRE_TRUSTED_PROXIES`, mehrere mit Komma); sonst zählen alle Besucher als eine Adresse. Der Proxy muss diese Adresse anhand der tatsächlichen Verbindung setzen. Liefert der lokale Proxy keine verwendbare Adresse, überspringt Quire die IP-Limits für Anmeldung und Registrierung und protokolliert einmalig eine Warnung. Das Anmeldelimit pro E-Mail-Adresse gilt weiterhin.

Den passenden Befehl mit eigener E-Mail und eigenem Namen ausführen:

```sh
# Linux
docker compose -f deploy/docker-compose.yml exec quire quire-server create-admin --email admin@example.org --name Anna
# Mac (als Dienstbenutzer)
 /usr/local/quire/bin/quire-server create-admin --config /usr/local/etc/quire/quire-server.toml --email admin@example.org --name Anna
```

Den ausgegebenen Link innerhalb von 24 Stunden einmal öffnen und das Passwort setzen. In der Administration unter Kontoeinladungen die E-Mail der zweiten Person eintragen, Administratorrechte abgewählt lassen und den erzeugten Link privat weitergeben. Anschließend das gewünschte Projekt über „Teilen“ freigeben. Die Registrierung bleibt geschlossen.

## Sicherung, Wiederherstellung und Updates

Eine Sicherung enthält `database.dump` im PostgreSQL-Custom-Format und `data/` einschließlich versteckter Verlaufsdateien. Auf einem zweiten Datenträger aufbewahren. Zugangsdaten, Konfiguration und zusätzliche Schriften separat sichern. Der Mac sichert täglich um 03:30 Uhr nach `/usr/local/var/backups/quire`; Ergebnis in `backup.log` im Logverzeichnis prüfen. Bei laufendem Schreibverkehr können Dump und Dateien unterschiedliche Zeitstände haben. Für einen garantiert gemeinsamen Stand Quire vorher sauber anhalten, PostgreSQL weiterlaufen lassen.

Auf Linux PostgreSQL-17-Client und rsync installieren. Für eine manuelle Sicherung aus dem Checkout in einer Root-Shell:

```sh
set -e
set -a
. deploy/.env
set +a
export PGHOST=127.0.0.1 PGUSER=quire PGDATABASE=quire PGPASSWORD="$POSTGRES_PASSWORD"
docker compose -f deploy/docker-compose.yml stop quire
trap 'docker compose -f deploy/docker-compose.yml start quire' EXIT
DATA_DIR=/var/lib/quire BACKUP_DIR=/var/backups/quire KEEP_DAYS=14 bash deploy/backup.sh
docker compose -f deploy/docker-compose.yml start quire
trap - EXIT
```

Auf dem Mac für eine konsistente manuelle Sicherung `sudo launchctl bootout system/de.quire.server` und danach `sudo launchctl kickstart system/de.quire.backup` ausführen. Warten, bis das neue vollständige Sicherungsverzeichnis in `backup.log` erscheint. Dann `sudo launchctl bootstrap system /Library/LaunchDaemons/de.quire.server.plist` ausführen. Beide Varianten behalten standardmäßig 14 Tage.

**Wiederherstellung auf einem frischen Zielhost.** Dieselbe Quire-Version installieren und wie oben nur Quire anhalten. Die folgenden Befehle setzen eine leere Datenbank voraus. Auf dem frischen Ziel hat Quire schon Tabellen angelegt; deshalb die Zieldatenbank zuerst neu anlegen. Vor einem Restore auf einem bestehenden Host dessen Stand separat sichern. Auf Linux die oben genannten PG-Variablen setzen, auf dem Mac als PostgreSQL-Eigentümer `export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH" PGHOST=127.0.0.1` verwenden. Als `SNAP` den absoluten Pfad der Sicherung setzen.

```sh
dropdb quire
createdb -O quire quire
pg_restore --exit-on-error --single-transaction --no-owner -U quire -d quire "$SNAP/database.dump"
```

Auf Linux als root `rsync -a --delete "$SNAP/data/" /var/lib/quire/` und `chown -R 39500:39500 /var/lib/quire` ausführen. Auf macOS `sudo rsync -a --delete "$SNAP/data/" /usr/local/var/quire/` und `sudo chown -R "$(id -un)" /usr/local/var/quire` ausführen (bei separatem Dienstkonto dessen Namen einsetzen). Quire wie nach der Sicherung starten. Healthcheck, Anmeldung, Projektdatei und Verlauf testen.

Vor Updates konsistent sichern, dann den gewünschten Release auschecken. Auf Linux `docker compose -f deploy/docker-compose.yml up -d --build` ausführen, auf dem Mac den Installationsbefehl wiederholen. Bei einem fehlgeschlagenen Schema-Update die gesicherte Version samt Datenstand wiederherstellen.

## Metriken

`GET /api/v1/metrics` liefert angemeldeten Administratoren Metriken im Prometheus-Textformat. Für automatische Abfragen ein separates zufälliges Geheimnis als `metrics_token` in der Server-TOML oder als `QUIRE_METRICS_TOKEN` in der Serverumgebung setzen. Prometheus sendet es als Bearer-Token. Bei Compose die Variable in der Deployment-Konfiguration an den Quire-Dienst durchreichen. Anfragen ohne gültige Zugangsdaten erhalten auch über Loopback den Status 404.

## Fehler eingrenzen

- Bei fehlender Web-App den lokalen Healthcheck und die Startseite getrennt testen. Das Web-Verzeichnis muss die gebaute `index.html` enthalten.
- Bei Anmeldeschleifen die öffentliche HTTPS-Adresse in der Konfiguration mit der Browseradresse vergleichen. Für HTTPS verwendet Quire das sichere Sitzungscookie `__Host-quire_session`. Nach einer Änderung den Dienst neu starten (Compose: `up -d`).
- Bei ausbleibender Live-Bearbeitung in den Browser-Netzwerkdetails den WebSocket-Handshake prüfen (HTTP 101). Bei Cookie-Anmeldung muss der Origin zur öffentlichen Adresse passen. Für Chat und Benachrichtigungen muss der SSE-Stream unter `/api/v1/events` offen bleiben.
- Bei nächtlichen Ausfällen am Mac `pmset -g custom`, die Dienstlogs und nach Neustarts den Zustand von PostgreSQL und Tailscale prüfen.

## Später: eigene Domain mit Caddy

DNS auf den Host zeigen lassen, TCP 80/443 zu Caddy freigeben und die Domain in `deploy/Caddyfile.example` ersetzen. Die Datei als Caddy-Konfiguration installieren und den Dienst neu laden. Caddy bezieht TLS-Zertifikate, reicht WebSockets durch und sendet Ereignisse ohne Pufferung. Die neue HTTPS-Adresse als `public_url` beziehungsweise `QUIRE_PUBLIC_URL` setzen und Quire neu starten. Anmeldung und Live-Bearbeitung über die neue Domain testen. Anschließend die bisherige Standard-Freigabe mit `tailscale funnel --https=443 off` abschalten.
