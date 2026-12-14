#!/usr/bin/env bash
# Damages the TEST stand on purpose and restores it from a backup. Only after up.sh, never on a real server.
[ -d "$HOME/stand" ] && [ ! -d /etc/switchyard ] || { echo "This is not the test stand."; exit 1; }
set -u
export PATH=/opt/node/bin:$PATH; S=$HOME/stand; D=~/switchyard/deploy
command -v restic >/dev/null || sudo DEBIAN_FRONTEND=noninteractive apt-get install -yq restic >/dev/null 2>&1; restic version
[ -s $S/backup.key ] || (umask 077; openssl rand -base64 33 > $S/backup.key)
B() { sudo env ENV_FILE=$S/env BACKUP_DIR=$S/backup BACKUP_KEY_FILE=$S/backup.key "$@"; }
N() { sudo -u postgres psql -qtA -d "$1" -c "select (select count(*) from calls)||' calls, '||(select count(*) from recordings)||' recordings, '||(select count(*) from pg_policies)||' rules'"; }
echo "--- before: $(N switchyard)"
echo "--- empty database must not be copied"; sudo -u postgres createdb sy_empty; sudo -u postgres psql -q -d sy_empty -c "create table tenants (id int)"; B DB_NAME=sy_empty bash $D/backup.sh run; sudo -u postgres dropdb sy_empty; echo "copies so far: $(sudo env RESTIC_PASSWORD_FILE=$S/backup.key restic -q -r $S/backup/repo snapshots --json 2>/dev/null | grep -o short_id | wc -l)"
echo "--- local only"; B bash $D/backup.sh run; cat $S/backup.json
echo "--- with a second place"; B BACKUP_REMOTE=$S/remote bash $D/backup.sh run; cat $S/backup.json
echo "--- verify"; B BACKUP_REMOTE=$S/remote bash $D/backup.sh verify; echo "exit $?"; cat $S/backup.json
echo "--- wrong key must fail"; echo wrong > /tmp/badkey; B BACKUP_KEY_FILE=/tmp/badkey bash $D/backup.sh verify 2>&1 | tail -1
echo "--- unreachable second place must fail loudly"; B BACKUP_REMOTE=/proc/nope bash $D/backup.sh run >/dev/null 2>&1; echo "exit $?"; cat $S/backup.json
echo "--- secrets readable in the repo? $(sudo grep -rlE "$(grep ^APP_SECRET $S/env | cut -d= -f2)" $S/backup/repo $S/remote | wc -l) files; leftovers: $(sudo ls $S/backup)"
echo "--- disaster: lose a recording and the data, then restore"
bash $D/dev/service.sh stop
F=$(ls -S $S/rec/*/*.wav | head -1); H=$(sha256sum < "$F"); rm "$F"
sudo -u postgres psql -q -d switchyard -c "delete from recordings" ; echo "damaged: $(N switchyard)"
sed -i 's/^APP_SECRET=.*/APP_SECRET=other/' $S/env
B BACKUP_REMOTE=$S/remote YES=1 STOP_SERVICE=true START_SERVICE=true bash $D/backup.sh restore | tail -3
echo "after: $(N switchyard)"; [ "$(sha256sum < "$F")" = "$H" ] && echo "recording is back, identical"; ls -l "$F" | cut -c1-40; grep -c '^APP_SECRET=other' $S/env; sudo -u postgres psql -qtAc "select datname from pg_database where datname like 'switchyard%'"
sudo chown ubuntu:ubuntu $S/env; bash $D/dev/service.sh start; sleep 4
(set -a; . $S/env; set +a; cd ~/switchyard/core; echo "--- watcher"; node src/watch.ts show; bash $D/dev/service.sh stop; echo "--- service stopped, two checks"; node src/watch.ts; node src/watch.ts; bash $D/dev/service.sh start; sleep 4; node src/watch.ts)
# The damaged copy that restore keeps on purpose. Here it is only test data.
for d in $(sudo -u postgres psql -qtAc "select datname from pg_database where datname like 'switchyard_before_%'"); do sudo -u postgres dropdb "$d"; done
