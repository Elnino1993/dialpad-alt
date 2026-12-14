#!/usr/bin/env bash
# Read-only health check: sudo ./deploy/check.sh
set -u
[ "$(id -u)" = 0 ] || { echo "Run with sudo."; exit 1; }
set -a; . /etc/switchyard/env; set +a
bad=0; t() { if eval "$2" >/dev/null 2>&1; then echo "ok    $1"; else echo "FAIL  $1"; bad=1; fi; }
fs() { /opt/freeswitch/bin/fs_cli -H 127.0.0.1 -p "$ESL_PASSWORD" -x "$1" 2>/dev/null; }
TEXT=switchyard-transcribe; grep -q '^WHISPER_MODEL=none' /etc/switchyard/env 2>/dev/null && TEXT=
for s in postgresql freeswitch switchyard $TEXT switchyard-outbox coturn caddy nftables; do t "$s is running" "systemctl is-active --quiet $s"; done
t "stock password is rejected" "! /opt/freeswitch/bin/fs_cli -H 127.0.0.1 -p ClueCon -x status"
t "FreeSWITCH is 1.11.5" "fs version | grep -q '1\.11\.5'"
t "browser and carrier profiles are up" "[ \$(fs 'sofia status' | grep -cE '(browser|carrier)\s+profile.*RUNNING') -ge 2 ]"
t "BulkVS line is configured" "fs 'sofia status gateway bulkvs' | grep -q NOREG"
for v in ice_verify_message_integrity=true rtp_dtls_client_cert_verify_mode=fingerprint rtp_auto_adjustment_wait_for_advertised_ms=1000 rtp_packet_not_advertised_reject_threshold=10; do t "protection ${v%%=*}" "[ \"\$(fs 'global_getvar ${v%%=*}')\" = '${v#*=}' ]"; done
for p in 8021 8080 8081 8084 5066 5070 5432; do t "port $p is closed to the internet" "! ss -Hltun 'sport = :$p' | awk '{print \$5}' | grep -qvE '^(127\.|\[::1\])'"; done
t "unused modules are not loaded" "! fs 'show modules' | grep -qE 'mod_(verto|xml_rpc|rtmp|sms|voicemail|python|lua),'"
t "website answers over HTTPS" "curl -fsS https://$DOMAIN/api/health | grep -q true"
t "FreeSWITCH reaches the call service" "ss -Htn state established '( dport = :8021 )' | grep -q ."
for x in watch backup verify; do t "timer $x is on" "systemctl is-active --quiet switchyard-$x.timer"; done
t "backup was made in the last 30 hours (add a company first)" "[ -n \"\$(find /var/lib/switchyard/backup.json -mmin -1800)\" ]"
t "disk has 10 GB free" "[ \$(df --output=avail -BG /var/lib | tail -1 | tr -dc 0-9) -ge 10 ]"
[ $bad = 0 ] && echo "Everything is ready." || echo "Look at the FAIL lines. Logs: journalctl -u switchyard -u freeswitch -n 50"
exit $bad
