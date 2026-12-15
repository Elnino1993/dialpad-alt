#!/usr/bin/env bash
# Gives FreeSWITCH the same certificate Caddy got for the domain, so desk phones can check whom they talk to.
# Run by a timer. A new certificate is put in at night only, because the phone profile restarts and drops calls on desk phones.
set -euo pipefail
. /etc/switchyard/env
SRC=$(find /var/lib/caddy -path "*certificates*/$DOMAIN/$DOMAIN.crt" 2>/dev/null | head -1)
[ -n "$SRC" ] || { echo "Caddy has no certificate for $DOMAIN yet"; exit 0; }
NEW=$(mktemp); cat "$SRC" "${SRC%.crt}.key" > "$NEW"
DIR=/etc/freeswitch/tls; FIRST=0; [ -f "$DIR/agent.pem" ] || FIRST=1
if cmp -s "$NEW" "$DIR/agent.pem" 2>/dev/null; then rm -f "$NEW"; exit 0; fi
HOUR=$(date +%H); if [ "$FIRST" = 0 ] && { [ "$HOUR" -lt 2 ] || [ "$HOUR" -gt 4 ]; }; then rm -f "$NEW"; echo "A new certificate waits for the night"; exit 0; fi
install -o root -g switchyard -m 0640 "$NEW" "$DIR/agent.pem"; cp "$DIR/agent.pem" "$DIR/tls.pem"; chgrp switchyard "$DIR/tls.pem"; chmod 0640 "$DIR/tls.pem"; rm -f "$NEW"
fs=/opt/freeswitch/bin/fs_cli; ESL="-P 8021 -p $ESL_PASSWORD"
if [ "$FIRST" = 1 ]; then $fs $ESL -x "sofia profile phones start" || true; else $fs $ESL -x "sofia profile phones restart" || true; fi
echo "Desk phones use the new certificate"
