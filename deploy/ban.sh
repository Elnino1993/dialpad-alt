#!/usr/bin/env bash
# The call service writes addresses that keep sending wrong desk phone passwords to this file. Here, as root, they are blocked for a day.
set -euo pipefail
F=/var/lib/switchyard/ban/list; [ -s "$F" ] || exit 0
mv "$F" "$F.work"
while read -r ip; do [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && nft add element inet switchyard banned "{ $ip timeout 24h }" 2>/dev/null && logger -t switchyard "banned $ip for 24 hours: wrong desk phone passwords"; done < "$F.work"
rm -f "$F.work"
