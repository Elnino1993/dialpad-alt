#!/usr/bin/env bash
# Attacks the test stand like bots and scanners do. Run after up.sh, on the stand only: bash deploy/dev/attack.sh
# Needs: nmap sipvicious sslscan (apt). Prints findings; it changes nothing except a test phone it adds and removes.
set -uo pipefail
REPO="$(cd "$(dirname "$0")/../.." && pwd)"; RUN=$HOME/stand; IP=$(hostname -I | awk '{print $1}'); D=phone.test; . "$RUN/secrets"
sql() { sudo -u postgres psql -d switchyard -qtAc "$1"; }
h() { echo; echo "== $*"; }
h "Open ports from outside (the firewall of a real server is not active on this stand)"
sudo nmap -sT -p- --min-rate 2000 -T4 "$IP" 2>/dev/null | grep -E "^[0-9]+/tcp" | sed 's/^/   /'
sudo nmap -sU -p 53,123,443,3478,5060,5061,5062,5070,5090,5094 "$IP" 2>/dev/null | grep -E "^[0-9]+/udp" | sed 's/^/   /'
h "What listens only inside the server"
ss -ltnp 2>/dev/null | awk 'NR>1{print "   " $4}' | sort -u | tr '\n' ' '; echo
h "SIP scanners on the carrier port 5060"
timeout 20 svmap "$IP" -p5060 2>&1 | tail -4 | sed 's/^/   /'
timeout 40 svwar -e100-120 "$IP" -p5060 -m INVITE 2>&1 | tail -4 | sed 's/^/   /'
h "Desk phone entrance on 5061"
ME=$(sql "select id from users where email = 'ann@e2e.test'"); TID=$(sql "select id from tenants where name = 'E2E'")
cd "$REPO/core"; set -a; . "$RUN/env"; set +a
PASS="attack-$(openssl rand -hex 12)"; SEALED=$(node --input-type=module -e "import { Vault } from './src/totp.ts'; process.stdout.write(new Vault(process.env.APP_SECRET).seal(Buffer.from('$PASS')))")
DEV=$(sql "insert into devices (tenant_id, mac, model, user_id, secret) values ('$TID','00a1b2c3d4e5','other','$ME','$SEALED') returning replace(id::text, '-', '')")
LOGIN=d$DEV;  : > "$RUN/ban.list"
echo "   $(node "$REPO/deploy/dev/attack/sip-tls.mjs" "$IP" "$D" "$LOGIN" "$PASS")"
sleep 3; echo "   expensive calls that reached the carrier: $(sql "select count(*) from calls where started_at > now() - interval '2 minutes' and customer !~ '^\+1305'") (must be 0)"
sleep 1; echo "   addresses handed to the firewall: $(sort -u "$RUN/ban.list" | tr '\n' ' ')(this stand's own address is allowed to be blocked here)"
sql "delete from devices where mac = '00a1b2c3d4e5'" >/dev/null
h "Encryption on 5061 and 443"
for p in 5061 443; do echo "   port $p:"; sslscan --no-colour --sni-name=$D "$IP:$p" 2>/dev/null | grep -E "SSLv|TLSv1\.[0-3] +(enabled|disabled)|Accepted|Heartbleed|Compression" | sed 's/^/     /' | head -14; done
h "Web: headers, sign-in guessing, settings address guessing"
curl -sk -o /dev/null -D - "https://$D/app.html" | grep -iE "^(strict|content-security|x-content|referrer|permissions|server)" | sed 's/^/   /'
for i in $(seq 1 10); do curl -sk -o /dev/null -w "%{http_code} " -H "Origin: https://$D" -H 'content-type: application/json' -d '{"email":"nobody@e2e.test","password":"wrong"}' "https://$D/api/login"; done; echo " <- ten wrong sign-ins"
KEY=$(curl -sk "https://$D/prov/x/1" -o /dev/null -w '%{http_code}'); echo "   unknown settings key: $KEY"
for i in $(seq 1 30); do curl -sk -o /dev/null -w "%{http_code} " "https://$D/prov/AAAAAAAAAAAAAAAAAAAAAAAA$i/805ec0aabb$(printf %02d $i).cfg"; done; echo " <- 30 guesses at the settings address"
for u in /api/state /api/admin /api/owner/companies /api/recordings/00000000-0000-0000-0000-000000000000 /api/v1/calls; do echo "   $u without signing in: $(curl -sk -o /dev/null -w '%{http_code}' "https://$D$u")"; done
for u in /directory /status /transcribed; do echo "   internal $u from outside: $(curl -s -m 3 -o /dev/null -w '%{http_code}' "http://$IP:8081$u")"; done
h "Payments"
echo "   Stripe webhook with a wrong signature: $(curl -sk -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -H 'stripe-signature: t=1,v1=00' -d '{"id":"evt_attack","object":"event","type":"invoice.paid"}' "https://$D/stripe/webhook") (must be 400)"
for i in 1 2 3 4; do curl -sk -o /dev/null -w "%{http_code} " -H "Origin: https://$D" -H 'content-type: application/json' -d "{\"email\":\"attack$i@e2e.test\",\"company\":\"Attack\",\"name\":\"Attack\"}" "https://$D/api/signup/start"; done; echo " <- four sign-ups from one address (the last must be 429)"
h "Known problems in the libraries"
(cd "$REPO/core" && npm audit --omit=dev 2>&1 | tail -3 | sed 's/^/   core: /'); (cd "$REPO/web" && npm audit --omit=dev 2>&1 | tail -3 | sed 's/^/   web: /')
# The sign-in and sign-up attacks above locked this address out for a while; restart the call service so the end-to-end checks can sign in again.
bash "$REPO/deploy/dev/service.sh" restart >/dev/null 2>&1 && echo "   call service restarted to lift the sign-in lock the attack caused"
