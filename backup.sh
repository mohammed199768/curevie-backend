#!/bin/bash
# Backs up the database and the uploaded files. Safe to run at any time: it only reads.
#
#   ./backup.sh                 one backup now (this is what the nightly cron job runs)
#
# Nightly schedule (once, as root on the server):
#   echo '15 3 * * * root cd /opt/curevie-backend && ./backup.sh >> /var/log/curevie-backup.log 2>&1' > /etc/cron.d/curevie-backup
#
# Optional settings, in /etc/curevie-backup.conf (shell syntax, chmod 600), never in the repository:
#   BACKUP_PASSPHRASE_FILE=/root/.curevie-backup-passphrase   encrypt every file with this passphrase (AES-256).
#                                                             Keep a copy of the passphrase OFF this server:
#                                                             without it the encrypted backups cannot be read.
#   BACKUP_RSYNC_TARGET=user@host:/path/                      copy each backup to another machine (rsync over SSH)
#   BACKUP_RCLONE_REMOTE=remote:bucket/path                   or to cloud storage through rclone
#   BACKUP_KEEP_DAYS=14                                       local copies older than this are deleted
#
# Restore: see restore-test.sh (it restores the newest backup into a scratch database and compares it).
set -euo pipefail
cd "$(dirname "$0")"

CONF=/etc/curevie-backup.conf
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"
KEEP_DAYS="${BACKUP_KEEP_DAYS:-14}"
PASSFILE="${BACKUP_PASSPHRASE_FILE:-}"

mkdir -p backups
chmod 700 backups
STAMP=$(date +%Y%m%d-%H%M%S)
DUMP="backups/curevie-$STAMP.dump"
FILES="backups/uploads-$STAMP.tar.gz"
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*"; }

log "database dump..."
docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom' > "$DUMP"
# A dump that cannot be listed is not a backup: stop loudly instead of keeping a broken file.
docker compose exec -T postgres pg_restore --list < "$DUMP" > /dev/null
log "database dump ok ($(du -h "$DUMP" | cut -f1))"

log "uploaded files..."
docker compose exec -T backend tar -czf - -C /app uploads > "$FILES"
tar -tzf "$FILES" > /dev/null
log "uploaded files ok ($(du -h "$FILES" | cut -f1))"

OUT=("$DUMP" "$FILES")
if [ -n "$PASSFILE" ]; then
  [ -s "$PASSFILE" ] || { log "passphrase file $PASSFILE is missing or empty"; exit 1; }
  for f in "${OUT[@]}"; do
    openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$PASSFILE" -in "$f" -out "$f.enc"
    rm -f "$f"
  done
  OUT=("$DUMP.enc" "$FILES.enc")
  log "encrypted"
else
  log "NOT encrypted (no BACKUP_PASSPHRASE_FILE set in $CONF)"
fi
chmod 600 "${OUT[@]}"

if [ -n "${BACKUP_RSYNC_TARGET:-}" ]; then
  rsync -a "${OUT[@]}" "$BACKUP_RSYNC_TARGET"
  log "copied to $BACKUP_RSYNC_TARGET"
elif [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
  rclone copy --include "$(basename "${OUT[0]}")" --include "$(basename "${OUT[1]}")" backups "$BACKUP_RCLONE_REMOTE"
  log "copied to $BACKUP_RCLONE_REMOTE"
else
  log "NO off-site copy (set BACKUP_RSYNC_TARGET or BACKUP_RCLONE_REMOTE in $CONF): this backup lives on the same disk as the data"
fi

find backups -maxdepth 1 -type f \( -name 'curevie-*' -o -name 'uploads-*' \) -mtime +"$KEEP_DAYS" -delete
log "done: ${OUT[*]}"
