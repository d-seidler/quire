#!/bin/bash
set -euo pipefail
[[ $(uname -s) == Darwin && $(uname -m) == arm64 && $EUID != 0 ]] || {
    echo "Run as the Homebrew owner on Apple Silicon macOS" >&2; exit 1;
}
url=${1:?Usage: [CADDY_TLS=internal|"CERT KEY"] bash deploy/macos/install.sh https://machine.tailnet.ts.net|http://host.intranet:39500 [binary web-directory]}
# CADDY_TLS: Caddy serves https://… in front of Quire, with its own certificate authority
# ("internal") or the given certificate and key files; Quire listens on loopback only.
caddy_tls=${CADDY_TLS:-}
if [[ -n $caddy_tls ]]; then
    [[ $url =~ ^https://[a-zA-Z0-9.-]+(:[0-9]+)?$ && ( $# == 1 || $# == 3 ) ]]
    if [[ $caddy_tls != internal ]]; then
        read -r cert key extra <<<"$caddy_tls"
        [[ -n $key && -z $extra && -f $cert && -f $key ]] || {
            echo 'CADDY_TLS must be "internal" or "CERT-FILE KEY-FILE"' >&2; exit 1;
        }
        cert=$(cd "$(dirname "$cert")" && pwd)/$(basename "$cert")
        key=$(cd "$(dirname "$key")" && pwd)/$(basename "$key")
    fi
else
    [[ ( $url =~ ^https://[a-zA-Z0-9.-]+$ || $url =~ ^http://[a-zA-Z0-9.-]+(:[0-9]+)?$ ) && ( $# == 1 || $# == 3 ) ]]
fi
# http://… = intranet without proxy: listen on all interfaces at the URL's port, no proxy trust.
intranet=false
port=39500
if [[ $url == http://* ]]; then
    intranet=true
    if [[ $url =~ :([0-9]+)$ ]]; then port=${BASH_REMATCH[1]}; else port=80; fi
fi
user=${SERVICE_USER:-$(id -un)}
[[ $user =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ && $(id -u "$user") != 0 ]]
group=$(id -gn "$user")
cd "$(dirname "$0")/../.."
brew=$(command -v brew)
brew list --versions postgresql@17 >/dev/null || brew install postgresql@17
pg=$("$brew" --prefix postgresql@17)/bin
if [[ -n $caddy_tls ]]; then
    brew list --versions caddy >/dev/null || brew install caddy
    caddy_bin=$("$brew" --prefix)/opt/caddy/bin/caddy
fi
if [[ $# == 1 ]]; then
    rustup target add wasm32-unknown-unknown
    cargo install --locked wasm-bindgen-cli --version 0.2.130
    brew list --versions brotli >/dev/null || brew install brotli
    npm ci
    bash scripts/build-web.sh
    cargo build --release -p quire-server
fi
binary=${2:-target/release/quire-server}
web=${3:-dist-web}
[[ -x $binary && -f $web/index.html ]]
# Register PostgreSQL in the system domain, running as its cluster owner.
sudo "$brew" services start --sudo-service-user="$(id -un)" postgresql@17
for ((i=0; i<60; i++)); do
    "$pg/pg_isready" -q && break
    sleep 1
done
"$pg/psql" -X -v ON_ERROR_STOP=1 -d postgres <<'SQL'
SELECT 'CREATE ROLE quire LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='quire')\gexec
SELECT 'CREATE DATABASE quire OWNER quire' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='quire')\gexec
SQL
prefix=/usr/local/quire
data=/usr/local/var/quire
logs=/usr/local/var/log/quire
cfg=/usr/local/etc/quire/quire-server.toml
agents=/Library/LaunchDaemons
caddy_home=/usr/local/var/quire-caddy
labels=(de.quire.server de.quire.backup)
[[ -z $caddy_tls ]] || labels+=(de.quire.caddy)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
sudo install -d "$prefix/bin" "$prefix/web" "$prefix/fonts" "${cfg%/*}"
sudo install -d -m 700 -o "$user" -g "$group" "$data" "$logs" /usr/local/var/backups/quire
if ! sudo test -e "$cfg"; then
    sed -e "s|https://machine.tailnet.ts.net|$url|" -e "s|/var/lib/quire|$data|" \
        -e "s|/usr/share/quire|$prefix|g" deploy/quire-server.example.toml > "$tmp/config"
    if $intranet; then
        sed -i '' -e "s|^bind = .*|bind = \"0.0.0.0:$port\"|" -e "s|^trust_proxy = true|trust_proxy = false|" "$tmp/config"
    fi
    sudo install -m 640 -o root -g "$group" "$tmp/config" "$cfg"
fi
if [[ -n $caddy_tls ]]; then
    sudo grep -q '^bind = "127.0.0.1:39500"' "$cfg" ||
        echo "Warning: $cfg should have bind = \"127.0.0.1:39500\" and trust_proxy = true behind Caddy" >&2
    if [[ $caddy_tls == internal ]]; then
        tls="tls internal"
    else
        sudo install -d -m 750 -o root -g "$group" "${cfg%/*}/tls"
        sudo install -m 644 -o root -g "$group" "$cert" "${cfg%/*}/tls/cert.pem"
        sudo install -m 640 -o root -g "$group" "$key" "${cfg%/*}/tls/key.pem"
        tls="tls ${cfg%/*}/tls/cert.pem ${cfg%/*}/tls/key.pem"
    fi
    cat > "$tmp/Caddyfile" <<EOF
{
	admin off
	skip_install_trust
}

$url {
	$tls
	reverse_proxy /api/v1/events 127.0.0.1:39500 {
		flush_interval -1
	}
	reverse_proxy 127.0.0.1:39500
}
EOF
    "$caddy_bin" adapt --adapter caddyfile --config "$tmp/Caddyfile" >/dev/null
    sudo install -m 640 -o root -g "$group" "$tmp/Caddyfile" "${cfg%/*}/Caddyfile"
    sudo install -d -m 700 -o "$user" -g "$group" "$caddy_home"
fi
for ((i=${#labels[@]}-1; i>=0; i--)); do
    label=${labels[i]}
    if sudo launchctl print "system/$label" >/dev/null 2>&1; then
        sudo launchctl bootout "system/$label"
    fi
done
sudo install -m 755 "$binary" "$prefix/bin/quire-server"
sudo rsync -rlt --delete --chmod=D755,F644 "$web/" "$prefix/web/"
sudo install -m 755 deploy/backup.sh "$prefix/bin/backup.sh"
sudo -u "$user" "$prefix/bin/quire-server" migrate --config "$cfg"
for label in "${labels[@]}"; do
    sed -e "s|<string>_quire</string>|<string>$user</string>|" \
        -e "s|<string>CADDY_BIN</string>|<string>${caddy_bin:-}</string>|" \
        "deploy/macos/$label.plist" > "$tmp/$label.plist"
    sudo install -o root -g wheel -m 644 "$tmp/$label.plist" "$agents/$label.plist"
    sudo launchctl bootstrap system "$agents/$label.plist"
done
echo "sudo -u $user $prefix/bin/quire-server create-admin --config $cfg --email EMAIL --name NAME"
if [[ -n $caddy_tls ]]; then
    echo "HTTPS via Caddy: $url (ports 443 and 80 open in the macOS firewall for caddy)"
    if [[ $caddy_tls == internal ]]; then
        root=$caddy_home/data/caddy/pki/authorities/local/root.crt
        for ((i=0; i<30; i++)); do
            sudo test -f "$root" && break
            sleep 1
        done
        sudo install -m 644 "$root" "$prefix/caddy-root.crt"
        echo "Trust $prefix/caddy-root.crt on every client (macOS: System keychain, Always Trust)"
    fi
elif $intranet; then
    echo "Intranet: $url (port $port open in the macOS firewall for quire-server)"
else
    echo "tailscale funnel --bg 39500"
fi
