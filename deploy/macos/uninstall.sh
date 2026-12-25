#!/bin/bash
set -euo pipefail
[[ $(uname -s) == Darwin && $EUID == 0 ]]
[[ $# == 0 || ( $# == 1 && $1 == --purge ) ]]
for label in de.quire.caddy de.quire.backup de.quire.server; do
    if launchctl print "system/$label" >/dev/null 2>&1; then launchctl bootout "system/$label"; fi
    rm -f "/Library/LaunchDaemons/$label.plist"
done
rm -rf /usr/local/quire/bin /usr/local/quire/web
if [[ ${1:-} == --purge ]]; then
    rm -rf /usr/local/var/quire /usr/local/etc/quire /usr/local/quire/fonts /usr/local/var/log/quire \
        /usr/local/var/quire-caddy /usr/local/quire/caddy-root.crt
fi
echo "PostgreSQL and backups retained."
