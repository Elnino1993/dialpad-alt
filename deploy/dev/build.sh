#!/usr/bin/env bash
# Builds the same pinned FreeSWITCH as install.sh inside a test container (Ubuntu 24.04, no systemd).
# For tests only. Production uses deploy/install.sh on Debian 12.
set -euo pipefail
trap 'echo "BUILD FAILED at line $LINENO"' ERR
HERE="$(cd "$(dirname "$0")" && pwd)"
eval "$(grep -E '^(FS_REV|SOFIA_REV|SPANDSP_REV|NODE_VERSION|NODE_SHA)=' "$HERE/../install.sh")"
JOBS=${JOBS:-8}
SRC=$HOME/build
say() { printf '\n== %s  %s\n' "$(date +%T)" "$*"; }

say Packages
export DEBIAN_FRONTEND=noninteractive
sudo apt-get update -q
sudo -E apt-get install -yq --no-install-recommends ca-certificates curl git xz-utils build-essential cmake autoconf automake libtool libtool-bin pkg-config yasm nasm bison zlib1g-dev uuid-dev \
  libssl-dev libcurl4-openssl-dev libpcre2-dev libedit-dev libsqlite3-dev libspeex-dev libspeexdsp-dev libldns-dev libsndfile1-dev libopus-dev libsrtp2-dev \
  libtiff-dev libjpeg-turbo8-dev libminiupnpc-dev libnatpmp-dev libncurses-dev libpq-dev unixodbc-dev libexpat1-dev libgdbm-dev libdb-dev \
  postgresql espeak-ng sox iproute2 procps sip-tester

mkdir -p "$SRC"; sudo mkdir -p /opt/freeswitch
fetch() {
  [ -d "$SRC/$1/.git" ] || git init -q "$SRC/$1"
  git -C "$SRC/$1" fetch -q --depth 1 "$2" "$3"; git -C "$SRC/$1" checkout -q -f FETCH_HEAD
  [ "$(git -C "$SRC/$1" rev-parse HEAD)" = "$3" ]; cd "$SRC/$1"
}
built() { [ "$(cat "/opt/freeswitch/.built-$1" 2>/dev/null)" = "$2" ]; }
mark() { echo "$2" | sudo tee "/opt/freeswitch/.built-$1" >/dev/null; }
built sofia "$SOFIA_REV" || { say sofia-sip; fetch sofia https://github.com/freeswitch/sofia-sip.git "$SOFIA_REV"; ./bootstrap.sh; ./configure --quiet; make -j"$JOBS" -s; sudo make -s install; sudo ldconfig; mark sofia "$SOFIA_REV"; }
built spandsp "$SPANDSP_REV" || { say spandsp; fetch spandsp https://github.com/freeswitch/spandsp.git "$SPANDSP_REV"; ./bootstrap.sh; ./configure --quiet; make -j"$JOBS" -s; sudo make -s install; sudo ldconfig; mark spandsp "$SPANDSP_REV"; }
built fs "$FS_REV" || {
  say FreeSWITCH; fetch freeswitch https://github.com/signalwire/freeswitch.git "$FS_REV"
  printf '%s\n' applications/mod_commands applications/mod_dptools codecs/mod_opus dialplans/mod_dialplan_xml endpoints/mod_sofia event_handlers/mod_event_socket \
    formats/mod_sndfile formats/mod_tone_stream loggers/mod_console loggers/mod_logfile xml_int/mod_xml_curl > modules.conf
  ./bootstrap.sh -j; ./configure --quiet --prefix=/opt/freeswitch; make -j"$JOBS" -s; sudo make -s install; mark fs "$FS_REV"
}
if [ "$(/opt/node/bin/node -v 2>/dev/null || true)" != "$NODE_VERSION" ]; then
  say Node; curl -fsSLo /tmp/node.tar.xz "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-linux-x64.tar.xz"
  echo "$NODE_SHA  /tmp/node.tar.xz" | sha256sum -c -; sudo mkdir -p /opt/node; sudo tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1
fi
say "BUILD DONE"; /opt/freeswitch/bin/freeswitch -version; /opt/node/bin/node -v
