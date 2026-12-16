#!/usr/bin/env bash
# Installs or updates the whole stand on a fresh Debian 12 server. Safe to run again.
#   sudo ./deploy/install.sh
set -euo pipefail
trap 'echo "Stopped at line $LINENO. Nothing after it was done. Fix the cause and run again." >&2' ERR
FS_REV=4bd5e8085484b876ef69813d75bc73bbebf660cb      # FreeSWITCH v1.11.5
SOFIA_REV=32d723dd1877f00ac8fa119b2544a97c460593e2   # sofia-sip v1.13.20
SPANDSP_REV=51c5f417b1a9b9375a1b9c53ad7b78180de37611 # spandsp 3.1.1
# mod_audio_stream: the last MIT-licensed commit (later ones are AGPL), with the libwsc commit it pins as a submodule.
AUDIO_STREAM_REV=d219ede2740cb2820ce5ecb828dda69fd520290a
LIBWSC_REV=88ca0406e2c1a4428f9f868e66e0b35938611f7a
NODE_VERSION=v24.13.0
NODE_SHA=e798599612f4bb71333a3397ab0d095fd62214e115aea45aa858a145fc72d67e
REPO="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE=/etc/switchyard/env
say() { printf '\n== %s\n' "$*"; }
die() { echo "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Run with sudo."
. /etc/os-release
[ "${ID:-}" = debian ] && [ "${VERSION_ID:-}" = 12 ] || die "This script is written for Debian 12."
[ "$(uname -m)" = x86_64 ] || die "This script is written for x86_64."

if [ ! -f "$ENV_FILE" ]; then
  install -d -m 0750 /etc/switchyard
  install -m 0600 "$REPO/deploy/env.example" "$ENV_FILE"
  for k in ESL_PASSWORD DIRECTORY_SECRET TURN_SECRET; do echo "$k=$(openssl rand -hex 32)" >> "$ENV_FILE"; done
  die "Created $ENV_FILE. Fill it in with: nano $ENV_FILE   Then run this script again."
fi
grep -q "^APP_SECRET=." "$ENV_FILE" || echo "APP_SECRET=$(openssl rand -hex 32)" >> "$ENV_FILE"
[ -s /etc/switchyard/backup.key ] || (umask 077; openssl rand -base64 33 > /etc/switchyard/backup.key)
grep -q "^VOICES_DIR=" "$ENV_FILE" || echo "VOICES_DIR=/var/lib/switchyard/voices" >> "$ENV_FILE"
set -a; . "$ENV_FILE"; set +a
[[ "$DOMAIN" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]] || die "DOMAIN is missing or wrong in $ENV_FILE"
[[ "$PUBLIC_IP" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || die "PUBLIC_IP is missing or wrong"
ip -4 addr show | grep -qF "inet $PUBLIC_IP/" || die "PUBLIC_IP $PUBLIC_IP is not on this server's network card."
[[ "$ACME_EMAIL" == *@*.* ]] || die "ACME_EMAIL is missing"
[[ "$FALLBACK_NUMBER" =~ ^1[2-9][0-9]{2}[2-9][0-9]{6}$ ]] || die "FALLBACK_NUMBER must be 11 digits starting with 1"
[ -n "$BULKVS_IPS" ] || die "BULKVS_IPS is empty. Copy the addresses from the BulkVS portal."
for a in $BULKVS_IPS; do [[ "$a" =~ ^[0-9]+(\.[0-9]+){3}(/(2[4-9]|3[0-2]))?$ ]] || die "Bad address in BULKVS_IPS: $a"; done
[[ "$BULKVS_PROXY$BULKVS_USER$BULKVS_PASSWORD" != *[\<\>\&\"\']* ]] || die "BulkVS values may not contain < > & or quotes"
getent ahostsv4 "$DOMAIN" | grep -qF "$PUBLIC_IP" || die "$DOMAIN does not point to $PUBLIC_IP yet."

say "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq ca-certificates curl git xz-utils build-essential cmake autoconf automake libtool libtool-bin pkg-config yasm nasm bison zlib1g-dev uuid-dev \
  libssl-dev libcurl4-openssl-dev libpcre2-dev libedit-dev libsqlite3-dev libspeex-dev libspeexdsp-dev libldns-dev libsndfile1-dev libopus-dev libsrtp2-dev \
  libtiff-dev libjpeg62-turbo-dev libminiupnpc-dev libnatpmp-dev libncurses-dev libpq-dev unixodbc-dev libexpat1-dev libgdbm-dev libdb-dev libevent-dev \
  postgresql caddy coturn nftables espeak-ng sox restic unattended-upgrades

say "Accounts and folders"
getent group switchyard >/dev/null || groupadd --system switchyard
id freeswitch >/dev/null 2>&1 || useradd --system --home /var/lib/freeswitch --gid switchyard --shell /usr/sbin/nologin freeswitch
id switchyard_app >/dev/null 2>&1 || useradd --system --home /nonexistent --gid switchyard --shell /usr/sbin/nologin switchyard_app
install -d -o freeswitch -g switchyard -m 0750 /var/lib/freeswitch /var/lib/freeswitch/db /var/lib/freeswitch/certs /var/log/freeswitch
install -d -o freeswitch -g switchyard -m 2750 /var/lib/switchyard /var/lib/switchyard/recordings /var/lib/switchyard/recordings/unassigned
install -d -o switchyard_app -g switchyard -m 2750 /var/lib/switchyard/voices
install -d -o switchyard_app -g switchyard -m 0750 /var/lib/switchyard/watch /var/lib/switchyard/ban
install -d -m 0755 /opt/switchyard /opt/switchyard/bin /opt/switchyard/sounds /usr/local/src/switchyard

fetch() { # name, url, exact commit
  local d=/usr/local/src/switchyard/$1
  [ -d "$d/.git" ] || git init -q "$d"
  git -C "$d" fetch -q --depth 1 "$2" "$3"; git -C "$d" checkout -q -f FETCH_HEAD
  [ "$(git -C "$d" rev-parse HEAD)" = "$3" ] || die "Unexpected source for $1"
  cd "$d"
}
built() { [ "$(cat "/opt/freeswitch/.built-$1" 2>/dev/null)" = "$2" ]; }
install -d /opt/freeswitch
JOBS=$(nproc)
if ! built sofia "$SOFIA_REV"; then say "Building sofia-sip"; fetch sofia https://github.com/freeswitch/sofia-sip.git "$SOFIA_REV"; ./bootstrap.sh; ./configure --quiet; make -j"$JOBS" -s; make -s install; ldconfig; echo "$SOFIA_REV" > /opt/freeswitch/.built-sofia; fi
if ! built spandsp "$SPANDSP_REV"; then say "Building spandsp"; fetch spandsp https://github.com/freeswitch/spandsp.git "$SPANDSP_REV"; ./bootstrap.sh; ./configure --quiet; make -j"$JOBS" -s; make -s install; ldconfig; echo "$SPANDSP_REV" > /opt/freeswitch/.built-spandsp; fi
# The list of modules is part of the mark, so a server built with fewer modules is built again.
FS_MARK="$FS_REV conference"
if ! built fs "$FS_MARK"; then
  say "Building FreeSWITCH, 10 to 30 minutes"; fetch freeswitch https://github.com/signalwire/freeswitch.git "$FS_REV"
  printf '%s\n' applications/mod_commands applications/mod_dptools codecs/mod_opus dialplans/mod_dialplan_xml endpoints/mod_sofia event_handlers/mod_event_socket \
    formats/mod_sndfile formats/mod_tone_stream loggers/mod_console loggers/mod_logfile xml_int/mod_xml_curl applications/mod_conference > modules.conf
  ./bootstrap.sh -j; ./configure --quiet --prefix=/opt/freeswitch; make -j"$JOBS" -s; make -s install; echo "$FS_MARK" > /opt/freeswitch/.built-fs
fi
# Live text: sends each recorded call's audio to the call service on this machine. Built against the FreeSWITCH above, as its README says.
# Only where LIVE_TEXT=1 asks for it: a failed build stops the script there, and nowhere else is it built or loaded.
if [ "${LIVE_TEXT:-}" = 1 ] && ! built audio_stream "$AUDIO_STREAM_REV $FS_MARK"; then
  say "Building mod_audio_stream"; fetch mod_audio_stream https://github.com/amigniter/mod_audio_stream.git "$AUDIO_STREAM_REV"
  git submodule update -q --init libs/libwsc; [ "$(git -C libs/libwsc rev-parse HEAD)" = "$LIBWSC_REV" ] || die "Unexpected source for libwsc"
  rm -rf build; mkdir build; cd build; PKG_CONFIG_PATH=/opt/freeswitch/lib/pkgconfig cmake -DCMAKE_BUILD_TYPE=Release .. >/dev/null; make -j"$JOBS" -s; make -s install
  [ -f /opt/freeswitch/mod/mod_audio_stream.so ] || die "mod_audio_stream was not installed into /opt/freeswitch/mod"
  echo "$AUDIO_STREAM_REV $FS_MARK" > /opt/freeswitch/.built-audio_stream
fi

say "Node.js $NODE_VERSION"
if [ "$(/opt/node/bin/node -v 2>/dev/null)" != "$NODE_VERSION" ]; then
  T=$(mktemp -d); curl -fsSLo "$T/node.tar.xz" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz"
  echo "$NODE_SHA  $T/node.tar.xz" | sha256sum -c -; install -d /opt/node; tar -xJf "$T/node.tar.xz" -C /opt/node --strip-components=1
fi
export PATH=/opt/node/bin:$PATH

say "Application"
install -d /opt/switchyard/core /opt/switchyard/web
cp -a "$REPO/core/package.json" "$REPO/core/package-lock.json" "$REPO/core/src" "$REPO/core/db" /opt/switchyard/core/
(cd /opt/switchyard/core && npm ci --omit=dev --ignore-scripts --no-fund --no-audit)
(cd "$REPO/web" && npm ci --no-fund --no-audit && npm run build) && cp -a "$REPO/web/dist" /opt/switchyard/web/
install -m 0755 "$REPO/deploy/backup.sh" /opt/switchyard/bin/backup.sh
chown -R root:root /opt/switchyard; chmod -R a+rX,go-w /opt/switchyard

say "Voice messages"
voice() { [ -f "/opt/switchyard/sounds/$1.wav" ] && return; espeak-ng -v en-us -s 150 -w /tmp/sy-voice.wav "$2"; sox /tmp/sy-voice.wav -r 8000 -c 1 -b 16 "/opt/switchyard/sounds/$1.wav" ${3:-}; }
# Only for the fallback route, when the call service is down. Everything else is spoken by the service itself.
voice greeting "Thank you for calling. This call may be recorded and transcribed. Please hold while we connect you."
voice voicemail "Nobody is available right now. Please leave a message after the tone."
[ -f /opt/switchyard/sounds/beep.wav ] || sox -n -r 8000 -c 1 -b 16 /opt/switchyard/sounds/beep.wav synth 0.4 sine 1000 vol 0.4
[ -f /opt/switchyard/sounds/hold.wav ] || bash "$REPO/deploy/hold-music.sh" /opt/switchyard/sounds/hold.wav
chmod a+r /opt/switchyard/sounds/*.wav

TEXT=switchyard-transcribe
if [ "${WHISPER_MODEL:-small}" = none ]; then TEXT=; else say "Speech to text, a few minutes the first time"; bash "$REPO/deploy/whisper.sh" "${WHISPER_MODEL:-small}"; fi
# Live text uses the same model through whisper-server, only where the server allows it.
LIVE=; if [ "${LIVE_TEXT:-}" = 1 ]; then [ -n "$TEXT" ] || die "LIVE_TEXT=1 needs speech to text: set WHISPER_MODEL to small or turbo."; LIVE=switchyard-whisper; fi

say "Database"
systemctl enable --now postgresql
sudo -u postgres psql -qtAc "select 1 from pg_database where datname='switchyard'" | grep -q 1 || sudo -u postgres createdb switchyard
(cd /opt/switchyard/core && sudo -u postgres env ADMIN_DATABASE_URL='postgres://postgres@/switchyard?host=/var/run/postgresql' /opt/node/bin/node src/cli.ts migrate)
# Without speech recognition nothing may be put in line for it.
if [ -z "$TEXT" ]; then sudo -u postgres psql -d switchyard -qc "alter table tenants alter transcribe set default false; update tenants set transcribe = false where transcribe; delete from transcripts where status in ('waiting','running')"
else sudo -u postgres psql -d switchyard -qc "alter table tenants alter transcribe set default true"; fi

say "Configuration"
install -d -o root -g switchyard -m 0750 /etc/freeswitch
cp -r "$REPO/deploy/freeswitch/." /etc/freeswitch/
if [ -n "$LIVE" ]; then sed -i 's|</modules>|  <load module="mod_audio_stream"/>\n</modules>|' /etc/freeswitch/autoload_configs/modules.conf.xml; fi
{ echo '<include>'; for p in "domain_name=$DOMAIN" "public_ip=$PUBLIC_IP" "esl_password=$ESL_PASSWORD" "directory_secret=$DIRECTORY_SECRET" "bulkvs_proxy=$BULKVS_PROXY" "bulkvs_user=$BULKVS_USER" "bulkvs_password=$BULKVS_PASSWORD" "fallback_number=$FALLBACK_NUMBER" "sounds=$SOUNDS_DIR" "recordings=$RECORDINGS_DIR" "phone_certs=/etc/freeswitch/tls"; do echo "  <X-PRE-PROCESS cmd=\"set\" data=\"$p\"/>"; done; echo '</include>'; } > /etc/freeswitch/secrets.xml
{ echo '<configuration name="acl.conf"><network-lists><list name="carriers" default="deny">'; for a in $BULKVS_IPS; do [[ $a == */* ]] || a=$a/32; echo "  <node type=\"allow\" cidr=\"$a\"/>"; done; echo '</list></network-lists></configuration>'; } > /etc/freeswitch/autoload_configs/acl.conf.xml
chown -R root:switchyard /etc/freeswitch; chmod -R u=rwX,g=rX,o= /etc/freeswitch
install -m 0644 "$REPO/deploy/Caddyfile" /etc/caddy/Caddyfile
install -d -o root -g switchyard -m 0750 /etc/freeswitch/tls
install -m 0755 "$REPO/deploy/phone-cert.sh" "$REPO/deploy/ban.sh" /opt/switchyard/bin/
install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironment=DOMAIN=%s ACME_EMAIL=%s\n' "$DOMAIN" "$ACME_EMAIL" > /etc/systemd/system/caddy.service.d/switchyard.conf
install -m 0644 "$REPO"/deploy/systemd/*.service "$REPO"/deploy/systemd/*.timer /etc/systemd/system/
cat > /etc/turnserver.conf <<T
listening-port=3478
listening-ip=$PUBLIC_IP
relay-ip=$PUBLIC_IP
min-port=49160
max-port=49400
fingerprint
use-auth-secret
static-auth-secret=$TURN_SECRET
realm=$DOMAIN
no-tls
no-dtls
no-cli
no-multicast-peers
denied-peer-ip=0.0.0.0-255.255.255.255
allowed-peer-ip=$PUBLIC_IP
user-quota=8
total-quota=200
syslog
T
chown root:turnserver /etc/turnserver.conf; chmod 0640 /etc/turnserver.conf

say "Firewall"
SSH_PORTS=$(sshd -T 2>/dev/null | awk '$1=="port"{print $2}' | sort -u | paste -sd, -); SSH_PORTS=${SSH_PORTS:-22}
cat > /etc/nftables.conf <<T
#!/usr/sbin/nft -f
table inet switchyard
delete table inet switchyard
table inet switchyard {
  set carriers { type ipv4_addr; flags interval; elements = { $(echo $BULKVS_IPS | sed 's/ /, /g') } }
  set phone_rate { type ipv4_addr; flags dynamic, timeout; timeout 2m; }
  # Filled by ban.sh with addresses that keep sending wrong phone passwords.
  set banned { type ipv4_addr; flags timeout; }
  chain input {
    type filter hook input priority 0; policy drop;
    iif lo accept
    ct state established,related accept
    ct state invalid drop
    meta l4proto { icmp, ipv6-icmp } accept
    tcp dport { $SSH_PORTS } accept
    tcp dport { 80, 443, 3478 } accept
    udp dport { 443, 3478 } accept
    udp dport 49160-49400 accept
    udp dport 16384-20000 accept
    # Only the phone port: an office with one badly set up phone must still reach the website and the app.
    ip saddr @banned tcp dport 5061 drop
    # Desk phones connect from anywhere, but only so often: scanners hit a wall long before they could guess a password.
    tcp dport 5061 ct state new add @phone_rate { ip saddr limit rate over 20/minute burst 20 packets } drop
    tcp dport 5061 accept
    ip saddr @carriers udp dport 5060 accept
    ip saddr @carriers tcp dport 5060 accept
  }
}
T
nft -c -f /etc/nftables.conf
systemctl enable nftables; nft -f /etc/nftables.conf

say "Starting"
systemctl daemon-reload
[ -n "$TEXT" ] || systemctl disable --now switchyard-transcribe 2>/dev/null || true
[ -n "$LIVE" ] || systemctl disable --now switchyard-whisper 2>/dev/null || true
systemctl enable freeswitch switchyard $TEXT $LIVE switchyard-insight switchyard-outbox coturn caddy
systemctl restart freeswitch; sleep 4; systemctl restart $LIVE switchyard $TEXT switchyard-insight switchyard-outbox coturn caddy; sleep 3
/opt/switchyard/bin/backup.sh run; [ ! -f /var/lib/switchyard/backup.json ] || /opt/switchyard/bin/backup.sh verify
systemctl enable --now switchyard-phone-cert.timer switchyard-ban.path
systemctl enable --now switchyard-watch.timer switchyard-backup.timer switchyard-verify.timer
echo "Copy the backup key from /etc/switchyard/backup.key to a safe place outside this server. Without it the backups cannot be opened."
bash "$REPO/deploy/check.sh"
