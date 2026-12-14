#!/usr/bin/env bash
# Encrypted backups. Runs every night by itself; by hand:
#   sudo backup.sh run       make a backup now
#   sudo backup.sh verify    restore the newest one into a temporary database and compare
#   sudo backup.sh restore   bring this server back from the newest backup
#   sudo backup.sh list
set -euo pipefail
umask 077
ENV_FILE=${ENV_FILE:-/etc/switchyard/env}
[ "$(id -u)" = 0 ] || { echo "Run with sudo."; exit 1; }
set -a; . "$ENV_FILE"; set +a
DB=${DB_NAME:-switchyard}; BASE=${BACKUP_DIR:-/var/backups/switchyard}; STATUS=${BACKUP_STATUS:-/var/lib/switchyard/backup.json}; REMOTE=${BACKUP_REMOTE:-}
export RESTIC_PASSWORD_FILE=${BACKUP_KEY_FILE:-/etc/switchyard/backup.key} RESTIC_CACHE_DIR=$BASE/cache
LOCAL=$BASE/repo; WORK=$BASE/work
[ -s "$RESTIC_PASSWORD_FILE" ] || { echo "No backup key at $RESTIC_PASSWORD_FILE"; exit 1; }
install -d -m 0711 "$BASE"; install -d -m 0700 "$BASE/cache" "$LOCAL"
exec 9> "$BASE/lock"; flock -w 3600 9 || { echo "Another backup is still running."; exit 1; }
trap 'rm -rf "$WORK"' EXIT
rm -rf "$WORK"; install -d -m 0700 "$WORK"
pg() { (cd / && sudo -u postgres "$@"); }
sql() { pg psql -v ON_ERROR_STOP=1 -qtA -d "$1" -c "$2"; }
repo() { local r=$1; shift; restic -q -r "$r" "$@"; }
ready() { repo "$1" cat config >/dev/null 2>&1 || repo "$1" init; }
field() { sed -n "s/.*\"$1\":\"\\{0,1\\}\\([^\",}]*\\).*/\\1/p" "$STATUS" 2>/dev/null || true; }
save() { # at, offsite, verified
  printf '{"at":"%s","offsite":%s%s}\n' "$1" "$2" "${3:+,\"verified\":\"$3\"}" > "$STATUS.new"; chmod 0644 "$STATUS.new"; mv "$STATUS.new" "$STATUS"; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# The copy on another server is preferred, because that is the one that matters after a disaster.
source_repo() { if [ -n "$REMOTE" ]; then echo "$REMOTE"; else echo "$LOCAL"; fi; }
load() { # repository, new database
  repo "$1" restore latest --tag switchyard --target "$WORK/out" --include "/state"
  pg createdb "$2"
  pg pg_restore --exit-on-error --no-owner -d "$2" < "$WORK/out/state/db.dump"
}

run() {
  local state=/state offsite=false
  # On a new server an empty copy would become the newest one, and restore would bring back nothing.
  [ "$(sql "$DB" "select count(*) from tenants")" -gt 0 ] || { echo "No company yet, so there is nothing to back up."; exit 0; }
  # Restic stores absolute paths, so the folder is given the same short name on every server.
  install -d -m 0700 "$WORK/root/state"
  pg pg_dump -Fc "$DB" > "$WORK/root$state/db.dump"
  cp "$ENV_FILE" "$WORK/root$state/env"
  ready "$LOCAL"
  (cd "$WORK/root" && repo "$LOCAL" backup --tag switchyard --host switchyard ./state)
  repo "$LOCAL" forget --tag switchyard --host switchyard --group-by host --keep-daily 14 --keep-weekly 4 --prune
  if [ -n "$REMOTE" ]; then
    # Recordings go only to the other server: a second copy on this disk would fill it and protect nothing.
    if ready "$REMOTE" && (cd "$WORK/root" && repo "$REMOTE" backup --tag switchyard --host switchyard ./state) \
      && (cd "$RECORDINGS_DIR" && repo "$REMOTE" backup --tag recordings --host switchyard .) \
      && repo "$REMOTE" forget --host switchyard --group-by host,tags --keep-daily 14 --keep-weekly 4 --prune; then
      [[ "$REMOTE" == /* ]] || offsite=true
    else echo "The copy to the other server failed. The local one is fine." >&2; save "$(now)" false "$(field verified)"; exit 1; fi
  fi
  save "$(now)" "$offsite" "$(field verified)"; echo "Backup is ready."
}
verify() {
  local from t=${DB}_verify q live copy; from=$(source_repo)
  repo "$from" check --read-data-subset=5%
  pg dropdb --if-exists "$t"; trap "pg dropdb --if-exists '$t' || true; rm -rf '$WORK'" EXIT
  load "$from" "$t"
  # Nothing is ever deleted from these tables, so the copy can only be slightly behind.
  for q in tenants users calls; do
    live=$(sql "$DB" "select count(*) from $q"); copy=$(sql "$t" "select count(*) from $q"); echo "$q: $copy in the copy, $live now"
    [ "$copy" -gt 0 ] || [ "$live" = 0 ] || { echo "The copy has no $q."; exit 1; }; [ "$copy" -le "$live" ] || { echo "Counts do not match."; exit 1; }
  done
  [ "$(sql "$t" "select count(*) from pg_policies")" = "$(sql "$DB" "select count(*) from pg_policies")" ] || { echo "Protection rules between companies differ."; exit 1; }
  grep -q '^APP_SECRET=.' "$WORK/out/state/env" || { echo "Settings are missing in the copy."; exit 1; }
  save "$(field at)" "$(field offsite)" "$(now)"; echo "The backup was restored and checked."
}
restore() {
  local from t=${DB}_restored old=${DB}_before_$(date -u +%Y%m%d%H%M%S) s; from=$(source_repo)
  echo "Newest backup:"; restic -q -r "$from" snapshots --tag switchyard --latest 1
  echo "Calls will stop. The current database is kept as $old."
  [ "${YES:-}" = 1 ] || { read -rp "Type RESTORE to continue: " s; [ "$s" = RESTORE ] || { echo "Nothing was changed."; exit 1; }; }
  pg dropdb --if-exists "$t"; load "$from" "$t"   # the long part, while the old database still works
  ${STOP_SERVICE:-systemctl stop switchyard}
  if [ "$(pg psql -qtAc "select 1 from pg_database where datname='$DB'")" = 1 ]; then
    pg psql -q -c "select pg_terminate_backend(pid) from pg_stat_activity where datname='$DB'" >/dev/null; pg psql -q -c "alter database $DB rename to $old"; fi
  pg psql -q -c "alter database $t rename to $DB"
  # Without the old secret nobody could pass the second sign-in step.
  s=$(grep '^APP_SECRET=' "$WORK/out/state/env"); grep -v '^APP_SECRET=' "$ENV_FILE" > "$WORK/env"; echo "$s" >> "$WORK/env"; cat "$WORK/env" > "$ENV_FILE"
  if [ -n "$REMOTE" ]; then s=$(stat -c %U:%G "$RECORDINGS_DIR"); repo "$REMOTE" restore latest --tag recordings --target "$RECORDINGS_DIR"; chown -R "$s" "$RECORDINGS_DIR"; fi
  ${START_SERVICE:-systemctl start switchyard}; echo "Restored. Make a test call now."
}
case "${1:-}" in run) run;; verify) verify;; restore) restore;; list) restic -r "$(source_repo)" snapshots;; *) sed -n '2,7p' "$0"; exit 1;; esac
