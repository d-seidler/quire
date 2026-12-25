# Host Quire for two people

[Deutsch](hosting.md)

One Quire process serves the web app and manages active editing sessions. PostgreSQL 17 stores accounts and permissions. Project files and their history live separately on disk. All checkout paths below are relative to the repository root. Choose one host.

## Before you start

Sign in to Tailscale on the host. Enable MagicDNS and HTTPS in the tailnet and grant the device Funnel permission. Copy the full device name from the Tailscale device list. The public address is `https://<machine>.<tailnet>.ts.net`. Funnel makes Quire **accessible across the public internet**. To work only inside the institute network, Tailscale is not needed: see option C. On an institutional network, clear this with the operator. PostgreSQL and Quire need local ports 5432 and 39500 available.

## Option A · Linux with Docker Compose

Install Docker Engine with Compose v2 on Linux. Your user needs Docker access. The build downloads Rust, Node and Debian packages. Run these commands from the checkout.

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

Set `POSTGRES_PASSWORD` to the generated hex value and `QUIRE_PUBLIC_URL` to the public HTTPS address. The database password initializes the volume on first startup. When rotating it later, also change the PostgreSQL role password. Place any additional readable TTF, OTF or TTC fonts in `deploy/fonts/`. PostgreSQL publishes its port on loopback only. Quire uses host networking so that tailscaled appears as a loopback peer and IP-based sign-in limits can distinguish visitors. After checking the database, `serve` runs migrations before serving the first HTTP request.

## Option B · Mac mini without Docker

Use Apple Silicon, Xcode Command Line Tools, Homebrew under `/opt/homebrew`, stable Rust via rustup and Node 22 with npm. For the build, run `brew install node@22 cmake` and set `export PATH="/opt/homebrew/opt/node@22/bin:$PATH"`. The signed-in Homebrew owner needs sudo access. The installer uses that user’s PostgreSQL 17 cluster with default local authentication. Allow only trusted local users. If the cluster already runs as a login service, stop it with `brew services stop postgresql@17` before switching.

```sh
bash deploy/macos/install.sh https://machine.tailnet.ts.net
sudo pmset -a sleep 0 disksleep 0 autorestart 1
curl -fsS http://127.0.0.1:39500/healthz
```

Replace the device name in the command. To use prebuilt artifacts, pass their paths as the second and third arguments, for example `/tmp/build/quire-server /tmp/build/dist-web`. The service runs as the invoking user by default. To use an existing separate account, run `SERVICE_USER=_quire bash deploy/macos/install.sh …`. PostgreSQL runs as the Homebrew owner. The LaunchDaemons start in the system context. Subsequent installs preserve `/usr/local/etc/quire/quire-server.toml`. Place additional fonts in `/usr/local/quire/fonts`.

Test a restart after macOS updates, including Tailscale before user login. FileVault may require a local unlock after a cold start. Check status with `sudo launchctl print system/de.quire.server` and errors in `/usr/local/var/log/quire/server.log`. To uninstall, run `sudo bash deploy/macos/uninstall.sh`. Adding `--purge` also deletes project files, settings, fonts and logs. PostgreSQL and backups are preserved.

## Option C · Intranet without Tailscale

Quire is then reachable only inside the institute network (or via VPN), not from the internet. The server accepts connections directly on port 39500, without a proxy and without HTTPS. The address is `http://<machine>.<domain>:39500`. Everyone must use exactly this address: live editing checks that the browser comes from the configured address, and an IP address instead of the name counts as a different address.

**Linux with Docker Compose:** as in option A, but in `deploy/.env`:

```sh
QUIRE_PUBLIC_URL=http://quire.example.org:39500
QUIRE_BIND=0.0.0.0:39500
QUIRE_TRUST_PROXY=false
```

Open the port in the firewall for the institute network only, for example `sudo ufw allow from 10.0.0.0/8 to any port 39500 proto tcp` (adjust the network).

**Mac mini:** as in option B, but with the intranet address:

```sh
bash deploy/macos/install.sh http://macmini.example.org:39500
```

The installer then sets `bind = "0.0.0.0:39500"` and `trust_proxy = false`. On first start the macOS firewall asks whether `quire-server` may accept incoming connections: allow it. To switch an existing installation, change `bind`, `public_url` and `trust_proxy` in `/usr/local/etc/quire/quire-server.toml` and restart the service with `sudo launchctl kickstart -k system/de.quire.server`.

**Check:** from another computer in the network run `curl http://quire.example.org:39500/healthz`. Create the first account with `create-admin` as described under "Funnel and first sign-in"; skip the Funnel command there. In the desktop app, enter the same `http://` address as the server address.

**Without HTTPS,** passwords, session cookies and texts cross the network unencrypted. This is acceptable only on a trusted network. The browser marks the page as "not secure", and the copy buttons only select the text (then press Ctrl-C or Cmd-C). On a large network such as a university's, prefer HTTPS through Caddy (next paragraph).

**Mac mini with HTTPS on the intranet (Caddy):** Caddy accepts HTTPS on port 443 and forwards to Quire, which listens locally only (`bind = "127.0.0.1:39500"`, `trust_proxy = true`). For a first test, Caddy issues the certificate from its own certificate authority:

```sh
CADDY_TLS=internal bash deploy/macos/install.sh https://macmini.example.org
```

The installer sets up Caddy from Homebrew as the system service `de.quire.caddy` (configuration `/usr/local/etc/quire/Caddyfile`, log `caddy.log` in the log directory) and copies the root certificate to `/usr/local/quire/caddy-root.crt`. Copy this file to every computer that uses Quire and trust it there: on a Mac, double-click it, add it to the "System" keychain and choose "Always Trust" under "Trust", or run `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain caddy-root.crt`; on Windows run `certutil -addstore Root caddy-root.crt` as administrator. Browsers and the desktop app then use this trust. The macOS firewall must allow incoming connections for `caddy` (ports 443 and 80; 80 only redirects to HTTPS). Use the host name everyone can reach as the address; an IP address works too, but then everyone must use exactly that.

If the computing centre issues a certificate for the host name, there is no root certificate to distribute: run the installer again with `CADDY_TLS="/path/certificate.pem /path/key.pem"` (certificate chain in PEM format, key without a passphrase). Switch an existing `http://` installation first by setting `public_url = "https://…"`, `bind = "127.0.0.1:39500"` and `trust_proxy = true` in `/usr/local/etc/quire/quire-server.toml`; the installer warns if `bind` does not match.

## Funnel and first sign-in

On the host, run `tailscale funnel --bg 39500` and approve access if prompted. Check that `tailscale funnel status` shows the intended HTTPS address with a local destination. The public Funnel ports are 443 (default), 8443 and 10000. Port 39500 is the internal destination. From outside the tailnet, visit the public address with `/healthz` appended, then open the home page.

To check the request header before the first sign-in, capture one test request. On Linux, run `sudo tcpdump -A -s0 -i lo 'tcp dst port 39500'` (use `lo0` on Mac). From an external machine, run `curl --http1.1 https://machine.tailnet.ts.net/healthz`. Compare the first address in the local request’s `X-Forwarded-For` header with the client’s public IP. Stop the capture with Ctrl+C. Captures during normal use can contain cookies.

With `trust_proxy = true`, Quire uses the first `X-Forwarded-For` address only for loopback peers. If the proxy runs in another container or on another machine, list its exact IP address in `trusted_proxies` (`QUIRE_TRUSTED_PROXIES`, comma-separated); otherwise all visitors count as one address. Configure the proxy to set that first address from the actual connection. When the loopback proxy supplies no usable address, Quire skips the IP-based login and registration limits and logs a warning once. Per-email login limits still apply.

Run the appropriate command with your email and name. On Mac, run it as the service user.

```sh
# Linux
docker compose -f deploy/docker-compose.yml exec quire quire-server create-admin --email admin@example.org --name Anna
# Mac (as the service user)
 /usr/local/quire/bin/quire-server create-admin --config /usr/local/etc/quire/quire-server.toml --email admin@example.org --name Anna
```

Open the generated link once within 24 hours and set your password. In **Administration → Account invites**, enter the second person’s email, leave administrator rights unchecked and send the generated link privately. Then use **Share** on the desired project. Registration remains invite-only.

## Backups, restore and updates

A backup contains `database.dump` in PostgreSQL custom format and `data/`, including hidden history files. Keep it on a second disk. Back up credentials, configuration and additional fonts separately. The Mac backs up daily at 03:30 to `/usr/local/var/backups/quire`. Check `backup.log` in the log directory for the result. Writes during backup can leave the dump and files at different points in time. For a consistent backup, stop Quire cleanly first and keep PostgreSQL running.

On Linux, install the PostgreSQL 17 client and rsync. For a manual backup, run these commands from the checkout in a root shell.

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

For a consistent manual backup on Mac, run `sudo launchctl bootout system/de.quire.server`, then `sudo launchctl kickstart system/de.quire.backup`. Wait for the new complete backup directory to appear in `backup.log`. Then run `sudo launchctl bootstrap system /Library/LaunchDaemons/de.quire.server.plist`. Both setups retain backups for 14 days by default.

**Restore on a fresh host.** Install the same Quire version and stop only Quire as above. The following commands require an empty database. Quire has already created tables on the fresh host, so recreate the target database first. Before restoring on an existing host, back up its current state separately. On Linux, set the PG variables shown above. On Mac, run `export PATH="/opt/homebrew/opt/postgresql@17/bin:$PATH" PGHOST=127.0.0.1` as the PostgreSQL owner. Set `SNAP` to the absolute path of the backup.

```sh
dropdb quire
createdb -O quire quire
pg_restore --exit-on-error --single-transaction --no-owner -U quire -d quire "$SNAP/database.dump"
```

On Linux, run `rsync -a --delete "$SNAP/data/" /var/lib/quire/` and `chown -R 39500:39500 /var/lib/quire` as root. On macOS, run `sudo rsync -a --delete "$SNAP/data/" /usr/local/var/quire/` and `sudo chown -R "$(id -un)" /usr/local/var/quire` (substitute the service account name if using a separate account). Start Quire as after a backup. Test the health check, sign-in, a project file and its history.

Before updating, take a consistent backup and check out the desired release. On Linux, run `docker compose -f deploy/docker-compose.yml up -d --build`. On Mac, repeat the install command. If the schema update fails, restore the backed-up version and its matching data.

## Metrics

`GET /api/v1/metrics` serves Prometheus text to signed-in administrators. For automated scrapes, set a separate random secret as `metrics_token` in the server TOML or `QUIRE_METRICS_TOKEN` in the server environment and configure Prometheus to send it as a bearer token. With Compose, pass the variable through to the Quire service in your deployment configuration. Unauthenticated requests, including loopback requests, receive 404.

## Troubleshooting

- If the web app is missing, test the local health check and home page separately. The web directory must contain the built `index.html`.
- For sign-in loops, compare the public HTTPS address in the configuration with the browser address. Over HTTPS Quire uses the secure `__Host-quire_session` cookie. Restart the service after a change (Compose: `up -d`).
- If live editing stops, check the WebSocket handshake in the browser’s network panel (HTTP 101). For cookie sign-in, the origin must match the public address. Chat and notifications need the SSE stream at `/api/v1/events` to stay open.
- For overnight failures on Mac, check `pmset -g custom`, the service logs and the status of PostgreSQL and Tailscale after a restart.

## Later · Use a custom domain with Caddy

Point DNS at the host, allow TCP ports 80 and 443 through to Caddy and replace the domain in `deploy/Caddyfile.example`. Install the file as the Caddy configuration and reload the service. Caddy obtains TLS certificates, forwards WebSockets and sends events without buffering. Set the new HTTPS address as `public_url` or `QUIRE_PUBLIC_URL` and restart Quire. Test sign-in and live editing through the new domain. Then disable the previous default Funnel exposure with `tailscale funnel --https=443 off`.
