#!/bin/bash
# Proves that the newest database backup can be restored, without touching the live database:
# restores it into a scratch database inside the same PostgreSQL container, compares row counts of the
# main tables with the live database, then drops the scratch database.
#
#   ./restore-test.sh                      newest backups/curevie-*.dump or *.dump.enc
#   ./restore-test.sh backups/<file>       a specific backup
#
# A real recovery uses the same pg_restore command against the real database on a fresh server
# (after `docker compose up -d postgres`), followed by unpacking uploads-*.tar.gz into the uploads volume.
set -euo pipefail
cd "$(dirname "$0")"

CONF=/etc/curevie-backup.conf
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"
SCRATCH=curevie_restore_test
# ls fails when one of the two patterns matches nothing; that is normal, so its status is ignored.
FILE="${1:-$( (ls -1t backups/curevie-*.dump backups/curevie-*.dump.enc 2>/dev/null || true) | head -n 1)}"
[ -n "$FILE" ] && [ -f "$FILE" ] || { echo "no backup file found in backups/"; exit 1; }
echo "==> Testing $FILE"

read_backup() {
  case "$FILE" in
    *.enc) openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:${BACKUP_PASSPHRASE_FILE:?set BACKUP_PASSPHRASE_FILE in $CONF}" -in "$FILE" ;;
    *) cat "$FILE" ;;
  esac
}
psql_in() { docker compose exec -T postgres sh -c "psql -U \"\$POSTGRES_USER\" -d \"$1\" -At -v ON_ERROR_STOP=1 -c \"$2\""; }
drop_scratch() { psql_in postgres "DROP DATABASE IF EXISTS $SCRATCH" > /dev/null; }
trap drop_scratch EXIT

drop_scratch
psql_in postgres "CREATE DATABASE $SCRATCH" > /dev/null
echo "==> Restoring into the scratch database $SCRATCH..."
read_backup | docker compose exec -T postgres sh -c "pg_restore -U \"\$POSTGRES_USER\" -d $SCRATCH --no-owner --exit-on-error"

LIVE_DB=$(docker compose exec -T postgres sh -c 'printf %s "$POSTGRES_DB"')
STATUS=0
printf '%-22s %12s %12s\n' table backup live
for t in patients service_providers cases case_services case_invoices case_payment_records case_chat_messages; do
  b=$(psql_in "$SCRATCH" "SELECT COUNT(*) FROM $t" | tr -d '\r')
  l=$(psql_in "$LIVE_DB" "SELECT COUNT(*) FROM $t" | tr -d '\r')
  printf '%-22s %12s %12s\n' "$t" "$b" "$l"
  # The live database keeps growing after the backup, so the backup may hold fewer rows, never zero when live has some.
  if [ "$l" -gt 0 ] && [ "$b" -eq 0 ]; then STATUS=1; fi
done
TABLES=$(psql_in "$SCRATCH" "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public'" | tr -d '\r')
echo "==> Tables restored: $TABLES"
[ "$TABLES" -gt 0 ] || STATUS=1
if [ "$STATUS" -eq 0 ]; then echo "==> RESTORE TEST PASSED ($(date '+%Y-%m-%d %H:%M'))"; else echo "==> RESTORE TEST FAILED"; fi
exit "$STATUS"
