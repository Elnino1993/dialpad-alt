#!/usr/bin/env bash
# Starts the whole stand inside a test container, next to a pretend carrier. No real calls are possible.
#   bash deploy/dev/up.sh        start or restart
#   bash deploy/dev/up.sh stop   stop what this script started
set -euo pipefail
trap 'echo "up.sh failed at line $LINENO"' ERR
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
RUN=$HOME/stand; DOMAIN=phone.test; IP=$(hostname -I | awk '{print $1}')
FS=/opt/freeswitch/bin/freeswitch; export PATH=/opt/node/bin:$PATH
stop() {
  local p pid
  for p in "$RUN"/pid/*; do
    [ -s "$p" ] || continue
    pid=$(cat "$p"); sudo kill "$pid" 2>/dev/null || true
    for _ in $(seq 60); do sudo kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    : > "$p"
  done
}
mkdir -p "$RUN"/{pid,log,sounds,rec,carrier-rec}; stop
[ "${1:-}" = stop ] && { echo stopped; exit 0; }
[ -f "$RUN/secrets" ] || { umask 077; for k in ESL_PASSWORD DIRECTORY_SECRET TURN_SECRET; do echo "$k=$(openssl rand -hex 24)"; done > "$RUN/secrets"; umask 022; }
grep -q APP_SECRET "$RUN/secrets" || echo "APP_SECRET=$(openssl rand -hex 24)" >> "$RUN/secrets"
. "$RUN/secrets"
grep -q "$DOMAIN" /etc/hosts || echo "$IP $DOMAIN" | sudo tee -a /etc/hosts >/dev/null
spawn() { local n=$1; shift; setsid nohup "$@" > "$RUN/log/$n.log" 2>&1 < /dev/null & echo $! > "$RUN/pid/$n"; }

# Same voice files as install.sh
if [ ! -f "$RUN/sounds/voicemail.wav" ]; then
  for x in "notice|This call may be recorded and transcribed." "greeting|Thank you for calling. This call may be recorded and transcribed. Please hold while we connect you." "voicemail|Nobody is available right now. Please leave a message after the tone."; do
    espeak-ng -v en-us -s 150 -w /tmp/v.wav "${x#*|}"; sox /tmp/v.wav -r 8000 -c 1 -b 16 "$RUN/sounds/${x%%|*}.wav"; done
fi
[ -f "$RUN/sounds/beep.wav" ] || sox -n -r 8000 -c 1 -b 16 "$RUN/sounds/beep.wav" synth 0.4 sine 1000 vol 0.4

[ -f "$RUN/sounds/hold.wav" ] || bash "$REPO/deploy/hold-music.sh" "$RUN/sounds/hold.wav"

conf() { # name, source dir
  mkdir -p "$RUN/$1"/{db,log,run,certs,conf}; cp -r "$2/." "$RUN/$1/conf/"
}
conf core "$REPO/deploy/freeswitch"
# A certificate of its own for desk phones; the pretend desk phone does not check it.
[ -f "$RUN/tls/agent.pem" ] || { mkdir -p "$RUN/tls"; openssl req -x509 -newkey rsa:2048 -nodes -keyout "$RUN/tls/self.key" -out "$RUN/tls/self.crt" -days 3650 -subj "/CN=$DOMAIN" 2>/dev/null; cat "$RUN/tls/self.crt" "$RUN/tls/self.key" > "$RUN/tls/agent.pem"; cp "$RUN/tls/agent.pem" "$RUN/tls/cafile.pem"; }
{ echo '<include>'; for p in "domain_name=$DOMAIN" "public_ip=$IP" "esl_password=$ESL_PASSWORD" "directory_secret=$DIRECTORY_SECRET" "bulkvs_proxy=$IP:5090" bulkvs_user=none bulkvs_password=none "fallback_number=19545550188" "sounds=$RUN/sounds" "recordings=$RUN/rec" "phone_certs=$RUN/tls"; do echo "<X-PRE-PROCESS cmd=\"set\" data=\"$p\"/>"; done; echo '</include>'; } > "$RUN/core/conf/secrets.xml"
echo "<configuration name=\"acl.conf\"><network-lists><list name=\"carriers\" default=\"deny\"><node type=\"allow\" cidr=\"$IP/32\"/></list></network-lists></configuration>" > "$RUN/core/conf/autoload_configs/acl.conf.xml"
conf carrier "$REPO/deploy/dev/carrier"
printf '<include>\n<X-PRE-PROCESS cmd="set" data="public_ip=%s"/>\n<X-PRE-PROCESS cmd="set" data="rec=%s"/>\n<X-PRE-PROCESS cmd="set" data="certs=%s"/>\n</include>\n' "$IP" "$RUN/carrier-rec" "$RUN/tls" > "$RUN/carrier/conf/vars.xml"
# The pretend desk phone signs in only after a check has given it a login.
printf '<include>\n<X-PRE-PROCESS cmd="set" data="desk_user=none"/>\n<X-PRE-PROCESS cmd="set" data="desk_pass=none"/>\n<X-PRE-PROCESS cmd="set" data="desk_register=false"/>\n</include>\n' > "$RUN/carrier/conf/desk.xml"
fs() { spawn "$1" "$FS" -nc -nf -nonat -conf "$RUN/$1/conf" -log "$RUN/$1/log" -db "$RUN/$1/db" -run "$RUN/$1/run" -certs "$RUN/$1/certs"; }
fs carrier; fs core

sudo service postgresql start >/dev/null
sudo -u postgres psql -qtAc "select 1 from pg_database where datname='switchyard'" | grep -q 1 || sudo -u postgres createdb switchyard
(cd "$REPO/core" && npm ci --ignore-scripts --no-fund --no-audit >/dev/null)
PGHBA=$(sudo -u postgres psql -qtAc 'show hba_file')
sudo grep -q switchyard_app "$PGHBA" || { sudo sed -i '1i host switchyard switchyard_app 127.0.0.1/32 trust' "$PGHBA"; sudo service postgresql reload >/dev/null; }
sudo chmod o+x "$HOME"
(cd "$REPO/core" && sudo -u postgres env ADMIN_DATABASE_URL='postgres://postgres@/switchyard?host=/var/run/postgresql' /opt/node/bin/node src/cli.ts migrate)
cat > "$RUN/env" <<E
DOMAIN=$DOMAIN
RECORDINGS_DIR=$RUN/rec
FS_LOG=$RUN/core/log/freeswitch.log
SOUNDS_DIR=$RUN/sounds
VOICES_DIR=$RUN/voices
DATABASE_URL=postgres://switchyard_app@127.0.0.1/switchyard
ESL_PASSWORD=$ESL_PASSWORD
DIRECTORY_SECRET=$DIRECTORY_SECRET
TURN_SECRET=$TURN_SECRET
APP_SECRET=$APP_SECRET
BACKUP_STATUS=$RUN/backup.json
WATCH_STATE=$RUN/watch.json
BAN_FILE=$RUN/ban.list
MAIL_URL=log
NODE_EXTRA_CA_CERTS=
STRIPE_SECRET=sk_test_stand
STRIPE_WEBHOOK_SECRET=whsec_stand
STRIPE_HOST=127.0.0.1:12111:http
BULKVS_API_URL=http://127.0.0.1:12112/api/v1.0
BULKVS_API_USER=stand
BULKVS_API_KEY=stand
BULKVS_TRUNK_GROUP=Stand
E
sleep 4
[ -x /opt/whisper/whisper-cli ] || sudo bash "$REPO/deploy/whisper.sh" small
# A pretend Stripe: Checkout pages, and signed events to the call service through Caddy, as Stripe sends them.
spawn stripe env FAKE_STRIPE_PORT=12111 FAKE_STRIPE_WEBHOOK=https://$DOMAIN/stripe/webhook FAKE_STRIPE_WEBHOOK_SECRET=whsec_stand node "$REPO/deploy/dev/stripe/fake.mjs"
# A pretend BulkVS API: numbers for sale and orders, nothing real is bought.
spawn bulkvs env FAKE_BULKVS_PORT=12112 node "$REPO/deploy/dev/carrier/bulkvs.mjs"
(cd "$REPO/core"; set -a; . "$RUN/env"; set +a; spawn service node src/main.ts; spawn outbox node src/outbox.ts; TRANSCRIBE_THREADS=4 spawn transcribe nice -n 19 node src/transcribe.ts)
[ -d "$REPO/web/dist" ] && [ -z "${REBUILD:-}" ] || (cd "$REPO/web" && npm ci --no-fund --no-audit >/dev/null && npm run build >/dev/null)
sed "s#/opt/switchyard/web/dist#$REPO/web/dist#; s#email {\$ACME_EMAIL}#local_certs#" "$REPO/deploy/Caddyfile" > "$RUN/Caddyfile"
spawn caddy sudo env DOMAIN=$DOMAIN HOME=/root caddy run --config "$RUN/Caddyfile" --adapter caddyfile
spawn turn turnserver -n --listening-port=3478 --listening-ip="$IP" --relay-ip="$IP" --min-port=49160 --max-port=49400 --fingerprint --use-auth-secret --static-auth-secret="$TURN_SECRET" --realm=$DOMAIN --no-tls --no-dtls --no-cli --no-multicast-peers --denied-peer-ip=0.0.0.0-255.255.255.255 --allowed-peer-ip="$IP" --pidfile=/tmp/turn.pid --log-file=stdout
sleep 4
curl -fsSk "https://$DOMAIN/api/health" && echo " stand is up on $IP"
