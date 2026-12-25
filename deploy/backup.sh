#!/bin/bash
set -euo pipefail
umask 077
: "${DATA_DIR:?set DATA_DIR}" "${BACKUP_DIR:?set BACKUP_DIR}"
days=${KEEP_DAYS:-14}
[[ $days =~ ^[1-9][0-9]*$ && -d $DATA_DIR ]]
mkdir -p "$BACKUP_DIR"
source_dir=$(cd "$DATA_DIR" && pwd -P)
destination=$(cd "$BACKUP_DIR" && pwd -P)
case "$destination/" in "$source_dir/"*) echo "Backup inside data directory" >&2; exit 1;; esac
stage=$(mktemp -d "$destination/.partial.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
pg_dump -Fc -f "$stage/database.dump"
rsync -a "$source_dir/" "$stage/data/"
name="quire-$(date -u +%Y%m%dT%H%M%SZ)-${stage##*.}"
mv "$stage" "$destination/$name"
find "$destination" -mindepth 1 -maxdepth 1 -type d -name 'quire-????????T??????Z-????????' -mmin "+$((days * 1440))" -exec rm -rf {} +
echo "$destination/$name"
