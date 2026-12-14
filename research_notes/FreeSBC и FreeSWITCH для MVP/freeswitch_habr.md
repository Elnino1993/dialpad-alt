# FreeSWITCH as a telephony core, and the MTS Exolve Habr article

State as of 2026-12-14. "Cited Findings" were read at the source unless marked **(search summary)**, which means only a search engine's summary was seen. "Inferences" are the researcher's own reasoning.

## 1. What does the Habr article describe and what transfers?

### Takeaway
Read in full, with all 4 comments and the slides. It is a 7-minute promotional/conference write-up by the CTO of MTS Exolve, a large Russian telecom-API platform. It shows FreeSWITCH works well as a trimmed media core behind an SBC. It gives relative gains only, no absolute load figures, and its Kubernetes design solves a scale problem that a 13-agent product does not have.

### Cited Findings
Source for all bullets: [Habr article](https://habr.com/ru/companies/ru_mts/articles/922072/) (text or embedded slides), unless another link is given.

- Author Ilya Volynkin, CTO of MTS Exolve; published 27 June 2025; based on his True Tech Day talk.
- **History:** started on Asterisk about 7 years earlier; it was adequate while projects were few. With growth they saw sharply rising resource use and speech delay; he says lags of a couple of hundred ms already hurt conversation.
- **His own view on fit:** Asterisk is "excellent" for small and medium companies, but not for a million calls. The slide repeats it: Asterisk suits small/medium PBXs, FreeSWITCH suits complex operator-grade scenarios (video, WebRTC, softphones).
- **Why FreeSWITCH:** modularity. Putting every function into the voice core for each call was too expensive, because 80% of calls need only routing and simple processing.
- **Stated downsides:** rare skill set, few docs and examples, "you walk over the rakes yourself".
- **Custom builds (slide table):**

| Build | Reported result |
|---|---|
| Debian package 1.10.8 | baseline |
| "LTS-2024", tag "v1.10.11-lts" | +7% CPS over 1.10.8 |
| Community Docker images | within ±5%, no real gain |
| Custom minimal: Alpine 3.19, GCC-13 + LTO, jemalloc, only Sofia-SIP, ESL, mod_conference | −25% CPU at same load, +18% RPS |

- **Kubernetes problems:** SIP/RTP use dynamic ports and separate control and media planes, which Kubernetes networking handles badly. They removed some Kubernetes layers, used MetalLB (L2/BGP), a two-container sidecar (one for registration/control, one for voice) and a headless service to bypass NAT.
- **Final topology:** SBC at the edge, FreeSWITCH behind it. Slide: SIP 5060 goes client → SBC → FreeSWITCH; media (ports 10000-65000) goes directly client ↔ FreeSWITCH; container uses Docker **host** networking, marked "(!)". Stack named on the slide: FreeSWITCH + OpenSIPS + RTPEngine.
- **Claimed results:** horizontal scaling, +30% CPS (the slide credits RTP balancing and blue/green releases), 99.99% uptime. No methodology is shown.
- **API lesson:** many low-level APIs made support and regression testing hard, so business logic moved into an SDK that product services use to call low-level APIs. He concedes this looks less secure and leans on rules plus high trust in large corporate customers.
- **Future plans:** edge SIP, in-call noise suppression ("almost in production"), speech correction, live translation, no-code builder.
- **[Comments](https://habr.com/ru/companies/ru_mts/articles/922072/comments/) (4):** (1) asked about certification; the author says such platforms are not currently subject to mandatory certification and that the product meets Russian lawful-intercept rules. (2) A reader doubts the noise-suppression value because devices already filter noise. (3) A reader calls it a fairy tale and cites "8 years of pain" with telephony. No technical rebuttal.

**Errors or doubts in the article**
- It says FreeSWITCH is written in Lua. The source modules are C, e.g. [mod_dptools.c](https://github.com/signalwire/freeswitch/blob/master/src/mod/applications/mod_dptools/mod_dptools.c); Lua is one scripting option.
- It cites a "v1.10.11-lts" tag. The [official tags](https://api.github.com/repos/signalwire/freeswitch/git/matching-refs/tags/v1.10.1) for that range are only 1.10.1, 1.10.10, 1.10.11 and 1.10.12.

### Inferences
- **Transfers:** keep the core thin (media, bridge, record, conference) and put business logic outside; load only needed modules (also cuts attack surface, see section 2); run containers with host networking or use a plain VM; put an SBC or carrier allowlist in front; start AI per call on demand; hide raw ESL behind one internal call-control service; plan releases that drain calls.
- **Does not transfer:** Kubernetes, MetalLB, sidecars, custom compiler builds, edge SIP. Trusting customers to reach low-level APIs is wrong for a multi-tenant product sold to small businesses.
- The performance argument against Asterisk is irrelevant at this scale; by the author's own table Asterisk would also fit. The choice should rest on skills, security upkeep and features.

### Gaps
- No calls/day, concurrency, CPS, server counts, cost, team size or migration time. Percentages cannot be independently checked.

## 2. What is the project's status: releases, licence, maintainer, security?

### Takeaway
The project is active (1.11.5 released 2026-12-08), but 2026 brought 32 published advisories, including an unauthenticated-in-some-setups SIP command-execution bug that is **exploited in the wild and in CISA KEV**. Anyone self-hosting needs 1.11.3+ (preferably 1.11.5) and must also turn on fixes that ship disabled.

### Cited Findings
**Activity**
- Latest release [v1.11.5, 2026-12-08](https://github.com/signalwire/freeswitch/releases/tag/v1.11.5), whose notes urge all users to upgrade for critical fixes.
- [Release dates](https://github.com/signalwire/freeswitch/releases): 1.10.11 2023-12-22; 1.10.12 2024-08-03; then nothing until 1.11.0 2026-05-07; 1.11.1 05-26; 1.11.2 08-09; 1.11.3 08-28; 1.11.4 11-18; 1.11.5 12-08.
- [1.11.0](https://github.com/signalwire/freeswitch/releases/tag/v1.11.0) removed about 30 legacy modules, moved to PCRE2 (breaking changes), added Debian 13. [1.11.3](https://github.com/signalwire/freeswitch/releases/tag/v1.11.3) dropped Debian 11.
- [GitHub repo API](https://api.github.com/repos/signalwire/freeswitch): last push 2026-12-12; 5,366 stars; 1,934 forks; 1,330 open items, which [split](https://api.github.com/search/issues?q=repo:signalwire/freeswitch+type:issue+state:open) into 914 issues and 416 pull requests.
- [Commits API](https://api.github.com/repos/signalwire/freeswitch/commits): 220 commits in the last 12 months versus 204 in the 12 before. In the latest 100, most are attributed to two accounts (andywolk, morbit85).

**Licence and owner**
- [MPL 1.1](https://raw.githubusercontent.com/signalwire/freeswitch/master/COPYING).
- [SignalWire](https://signalwire.com/freeswitch) was founded by FreeSWITCH's creators and calls itself the primary maintainer. It says production use is free, and a free SignalWire account is needed for packages and downloads.

**Community versus paid**
- [Prebuilt packages need a SignalWire Personal Access Token](https://developer.signalwire.com/freeswitch/FreeSWITCH-Explained/Installation/HOWTO-Create-a-SignalWire-Personal-Access-Token_67240087); source code on GitHub does not.
- Paid offer is now called [FreeSWITCH Pro](https://signalwire.com/freeswitch): commercial support, hardened builds, priority patches, via sales contact. Older docs say Enterprise/Advantage; [Enterprise needs a subscription and gets tested commits before the public repo](https://signalwire.com/docs/platform/freeswitch/installing-freeswitch.md).
- [Two commercial modules](https://developer.signalwire.com/freeswitch/module-reference/commercial-modules/) are licensed per concurrent channel and bound to one machine: mod_com_amd and mod_com_g729. Packages target Debian 12/13, amd64 and arm64.
- SignalWire platform [support plans](https://signalwire.com/pricing/support-plans) show $0, then the greater of 5% of usage or $1,200/month, then 8% or $5,000/month. Whether these cover self-hosted FreeSWITCH was not confirmed.

**Security advisories**
- [Advisory list](https://github.com/signalwire/freeswitch/security/advisories): 3 published in 2023, none in 2024-2025, 32 in 2026 (6 critical); 23 of those appeared between 26 October and 3 November 2026.

| Advisory | Issue | Fix |
|---|---|---|
| [CVE-2026-116779](https://github.com/signalwire/freeswitch/security/advisories/GHSA-mg63-h38w-8p9p), 9.8 | One inbound SIP MESSAGE can run FreeSWITCH API commands, including OS commands. Default config affected. Needs any account where MESSAGE auth is enforced, but the stock directory contains a passwordless user. Inbound ACL does not cover MESSAGE. Exploitation observed. | 1.11.3; or `enable-chat=false` on profiles |
| [CVE-2026-119293](https://github.com/signalwire/freeswitch/security/advisories/GHSA-cw2f-3w8g-4x9q), critical | RTP Bleed/Inject: attacker can take over plaintext call media during setup | 1.11.2 **plus** setting `rtp_auto_adjustment_wait_for_advertised_ms` and `rtp_packet_not_advertised_reject_threshold`; both default to 0 |
| [CVE-2026-116790](https://github.com/signalwire/freeswitch/security/advisories/GHSA-rc25-33hp-6mv2), 9.1 | WebRTC legs accept forged ICE/STUN checks, so media can be redirected | 1.11.2 **plus** `ice_verify_message_integrity=true`; off by default |
| [CVE-2026-116789](https://github.com/signalwire/freeswitch/security/advisories/GHSA-8ghv-ccjr-4cx9), high | DTLS client certificate not tied to SDP fingerprint | 1.11.2; [stock config](https://github.com/signalwire/freeswitch/blob/master/conf/vanilla/vars.xml) still defaults to no check, needs `rtp_dtls_client_cert_verify_mode=fingerprint` |
| [CVE-2026-119292](https://github.com/signalwire/freeswitch/security/advisories/GHSA-w9xc-63w2-7q4x), high | RTP flood causes one-way audio, SRTP included | 1.11.2 |
| [CVE-2026-49841](https://github.com/signalwire/freeswitch/security/advisories/GHSA-wfrq-qvg2-f88f), critical | Pre-auth heap overflow in mod_verto HTTP | 1.11.1 |
| [CVE-2026-49840](https://github.com/signalwire/freeswitch/security/advisories/GHSA-g597-9fgg-ghg9), critical | Pre-auth heap overflow in libesl | 1.11.1 |

- [CISA KEV feed](https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json): CVE-2026-116779 added 2026-11-09, due 2026-11-12, forensic triage "Yes".
- The RTP flaw was reported in [June 2025, hardened August 2026, published November 2026](https://www.enablesecurity.com/advisories/ES2026-07-freeswitch-rtp-inject-rtp-bleed/).

**Open user-reported issues relevant here (not maintainer-confirmed)**
- [#3357](https://github.com/signalwire/freeswitch/issues/3357): 1.11.5 uses the system libsrtp2; Debian 13's NSS-backed build gets much slower with many SRTP legs. Reporter's test on 8 CPUs: 30 legs about 1.2% of operations over 1 ms, 120 legs about 11%.
- [#3355](https://github.com/signalwire/freeswitch/issues/3355): mod_callcenter longest-idle-agent connected two agents to one caller (seen on 1.10.12).
- [#3356](https://github.com/signalwire/freeswitch/issues/3356): a REGISTER refresh over WSS can briefly make a connected user look unregistered.

### Inferences
- MPL 1.1 is file-level copyleft. Running FreeSWITCH as a hosted service with a separate proprietary app should not force opening the app; modified FreeSWITCH files matter if distributed. Not legal advice.
- The 21-month release gap followed by five more releases in seven months means patching is now a standing duty, not an annual one.
- A busy advisory year partly reflects more scrutiny, but verto, ESL, XML-RPC, RTMP and MSRP all had pre-auth bugs: do not load or expose what is unused.

### Gaps
- No public price for FreeSWITCH Pro, AMD or G.729 licences.

## 3. Which Dialpad-like features does it provide?

### Takeaway
Nearly all call-handling primitives exist, so engineering effort goes into control logic, UI and reliability. Two features need care: human-versus-machine detection is a paid module, and the convenient AI audio-streaming module is AGPL-3.0.

### Cited Findings

| Feature | In FreeSWITCH? | Detail and source |
|---|---|---|
| Browser calling | Yes | [SIP over WSS](https://developer.signalwire.com/freeswitch/users-and-endpoints/webrtc-sip/) with JsSIP/SIP.js, or [Verto](https://developer.signalwire.com/freeswitch/users-and-endpoints/verto/) (JSON-RPC over WebSocket). You run certificates, sockets and NAT traversal. |
| Recording | Yes | [record_session](https://developer.signalwire.com/freeswitch/dialplan/dptools/) with pause/resume and mask/unmask |
| Voicemail, IVR | Yes | [Voicemail](https://developer.signalwire.com/freeswitch/applications/voicemail/), [IVR menus](https://developer.signalwire.com/freeswitch/applications/ivr-menus/) |
| Queues | Yes | [mod_callcenter](https://developer.signalwire.com/freeswitch/applications/call-queues/): longest-idle, round-robin, top-down, least talk time, fewest calls, ring-all. XML agent/tier config is unsuitable for multi-server shared DB |
| Ring groups | Yes | [Official recipe](https://developer.signalwire.com/freeswitch/recipes/ring-group/) |
| Conference | Yes | [Conferencing](https://developer.signalwire.com/freeswitch/applications/conferencing/) |
| Listen / whisper / barge | Yes | [eavesdrop, userspy, three_way](https://developer.signalwire.com/freeswitch/dialplan/dptools/); [source has whisper variables per leg](https://github.com/signalwire/freeswitch/blob/master/src/mod/applications/mod_dptools/mod_dptools.c). Keys 2/1/3/0 = speak to one side / other side / three-way / listen ([older docs](https://developer.signalwire.com/freeswitch/FreeSWITCH-Explained/Modules/mod-dptools/6586529/), search summary); current manual describes keys differently, so test |
| Beep detection | Yes | [mod_avmd](https://developer.signalwire.com/freeswitch/module-reference/applications/mod_avmd/) finds the beep; explicitly does not decide human or machine |
| Human/machine AMD | Paid | [mod_com_amd](https://developer.signalwire.com/freeswitch/FreeSWITCH-Explained/Modules/mod_com_amd_4653131), per simultaneous detection. Open alternative: [mod_amd port](https://github.com/rtckit/mod_amd), not evaluated |
| Voicemail drop | Build it | No ready feature found; assemble from playback, transfer and mod_avmd |

**Real-time audio for AI**
- [mod_audio_stream](https://github.com/amigniter/mod_audio_stream): WebSocket streaming, third party, pushed 2026-12-11. Community Edition is [AGPL-3.0](https://raw.githubusercontent.com/amigniter/mod_audio_stream/main/LICENSE); bidirectional audio and bridged playback are in commercial v1.1.0. Older mirrors describe MIT or a free 10-channel limit (search summary); the current README and licence file supersede them.
- mod_audio_fork: the original [drachtio repo URL now returns 404](https://github.com/drachtio/drachtio-freeswitch-modules); only forks remain, e.g. [this one](https://github.com/ccoreilly/drachtio-freeswitch-modules), whose README says tested with FreeSWITCH 1.8. A mirrored README stated AGPL-3 generally, MIT only with jambonz (search summary).

**Control interfaces**
- [ESL](https://developer.signalwire.com/freeswitch/integration/event-socket/) (TCP events and commands, inbound or outbound); [mod_xml_curl](https://developer.signalwire.com/freeswitch/integration/xml-curl/) serves directory/dialplan/config from your HTTP backend; mod_httapi gives step-by-step HTTP call control.
- Go: [percipia/eslgo](https://github.com/percipia/eslgo), MPL-2.0, pushed 2026-10-16.
- Node: [drachtio-fsmrf](https://github.com/drachtio/drachtio-fsmrf) MIT, June 2026; [shimaore/esl](https://github.com/shimaore/esl) Unlicense, December 2024; [node-esl](https://github.com/englercj/node-esl) MIT, January 2024.
- [FusionPBX](https://github.com/fusionpbx/fusionpbx), a web admin layer on FreeSWITCH, pushed 2026-12-13.

### Inferences
- For a hosted multi-tenant app, prefer SIP over WSS (standard client libraries, easier to swap the server later) and do not load mod_verto.
- AGPL in a commercial service needs a legal view, or buy the commercial edition. Transcribing the recording after the call avoids the module entirely and is the simplest MVP route.
- Since queue logic has an open double-answer report, either test mod_callcenter hard or implement simple ring logic in the app over ESL.
- 81% outbound makes voicemail drop and caller reputation more important than advanced queueing.

### Gaps
- Accuracy of mod_avmd or open mod_amd on US mobile voicemail: no reliable data found.

## 4. What is not covered?

### Takeaway
FreeSWITCH is an engine, not a phone service. Everything tied to US carriers and regulation must come from a carrier/CPaaS, and the product layer must be built.

### Cited Findings
- **SMS/MMS and 10DLC:** [mod_sms](https://developer.signalwire.com/freeswitch/module-reference/applications/mod_sms/) only routes text/chat through a chatplan. Carrier SMS/MMS and campaign registration are a separate hosted service.
- **STIR/SHAKEN:** partial. The [SIP code contains a `stir_shaken_attest` setting](https://github.com/signalwire/freeswitch/blob/master/src/mod/endpoints/mod_sofia/sofia_glue.c), and older docs call it a basic implementation requiring libstirshaken (search summary). It supplies no certificate or provider status.
- **Phone numbers:** SignalWire's own [capability map](https://developer.signalwire.com/freeswitch/reference/signalwire-map/) pairs FreeSWITCH DID routing (dialplan only) with number management on its hosted platform.
- **CNAM:** [mod_cidlookup](https://developer.signalwire.com/freeswitch/module-reference/applications/mod_cidlookup/) is a lookup module; data must come from a provider.
- **Mobile push, admin UI:** no APNs/FCM module in the [application module list](https://github.com/signalwire/freeswitch/tree/master/src/mod/applications); no web admin in the repo; FusionPBX is a separate project.

### Inferences
- E911 (registered addresses, dispatch routing), porting, 10DLC, CNAM registration and number supply should be bought from the trunk carrier. FreeSWITCH only routes the 911 call to that trunk.
- With ordinary trunks the carrier usually signs calls; confirm in the contract who signs and at what attestation level.
- Mobile needs an extra service: receive the incoming call event, send a push, wait for registration, then bridge.
- Also to build: tenants, users, number assignment, history, contacts, billing, analytics, consent handling, desktop/mobile apps.

### Gaps
- US duties of a reseller (FCC registration, E911, robocall filings) were not researched here.

## 5. Sizing, high availability, operational effort and toll fraud

### Takeaway
One modest server is far more than enough for this load. The real costs are patching, NAT/WebRTC audio faults, carrier incidents and fraud control, all falling on one developer.

### Cited Findings
- **No official sizing.** A core team member [said settings can change capacity by an order of magnitude](https://lists.freeswitch.org/pipermail/freeswitch-users/2021-February/134532.html); as an example a box may easily handle 1,000 G.711-to-G.711 calls, about half for G.729-to-G.711, and perhaps 10% for stereo Opus to G.729.
- Stock config limits: [1,000 sessions, 30 sessions/second](https://github.com/signalwire/freeswitch/blob/master/conf/vanilla/autoload_configs/switch.conf.xml).
- **HA:** [`track-calls`](https://developer.signalwire.com/freeswitch/users-and-endpoints/sip-profiles/) stores recovery state in a database. Older official docs describe a floating IP, shared database and `sofia recover`, with about 3-5 seconds of lost audio; users report failed recoveries (search summary of [HA page](https://developer.signalwire.com/freeswitch/FreeSWITCH-Explained/Configuration/High-Availability) and lists). The old HA and performance pages now redirect to general chapters.
- **Unsafe stock defaults:** [extension password 1234](https://github.com/signalwire/freeswitch/blob/master/conf/vanilla/vars.xml); [ESL listens on all interfaces, port 8021, password "ClueCon", ACL commented out](https://github.com/signalwire/freeswitch/blob/master/conf/vanilla/autoload_configs/event_socket.conf.xml); external SIP profile has [`auth-calls=false`](https://developer.signalwire.com/freeswitch/users-and-endpoints/sip-profiles/), trusting carrier IPs.
- **Toll fraud:** stolen PBX or trunk credentials are used for mass calls to premium/international numbers. CFCA's 2025 estimate for all telecom fraud is $41.82 billion (search summary; [CFCA](https://cfca.org/) page itself shows no PBX split).

### Inferences
**Load estimate (arithmetic on the given scenario)**
- About 22,000 min/month over 22 working days = 1,000 min/day. With 17-20% in the busiest hour that is 170-200 minutes, or roughly 3 simultaneous calls on average, perhaps 8-10 at peaks. The hard ceiling is near 13 agent calls plus queued callers and supervisors: plan for 25 calls (about 50 legs).
- Starting point: one dedicated-CPU VM, 4 vCPU / 8 GB, Debian, recordings moved to object storage. This is judgement, not a benchmark; load-test with SRTP, Opus-to-G.711 and recording on.
- Issue #3357 looks tolerable at about 50 legs, but test it, or build libsrtp with OpenSSL before growing.
- Prefer G.711 to trunks; G.729 adds licences and CPU.

**HA for one developer**
- Stage 1: one server, configuration as code, carrier failover to mobiles or voicemail on failure, rebuild tested. Stage 2: warm standby, trunk failover, registrations to both; accept that live calls drop. Live-call recovery is not worth it at first.
- Rough effort guess: 2-4 weeks for a safe basic call path, several months for a sellable multi-tenant product, then several hours a week plus on-call. No source supports exact numbers.

**Minimum controls before going live**
1. Run 1.11.5; do not start from `conf/vanilla`; remove passwordless and demo users.
2. `enable-chat=false` unless used; set the RTP, ICE and DTLS options from section 2, since upgrading alone is insufficient.
3. ESL on loopback/private network, new password, ACL. Only required modules. Never load XML-RPC, RTMP or Verto if unused.
4. Accept trunk SIP only from carrier IPs; prefer TLS/SRTP; short-lived client credentials.
5. Fraud limits at **both** carrier and app: international off by default, allowlist US/Canada and watch expensive North American area codes, per-tenant concurrency, rate and daily spend caps, off-hours alerts, prepaid or capped carrier balance.
6. Subscribe to GitHub advisories; aim to patch critical ones within a day.

**Overall judgement**
- Technically capable and cheap to run; capacity is not the constraint. For one developer the main argument against self-hosting in the first version is the security and on-call burden shown by 2026. A managed voice API first, with call control behind an interface that could later point to FreeSWITCH, lowers risk. Self-host now only if per-minute savings or media control clearly justify that burden.

### Gaps
- No current independent benchmark for FreeSWITCH 1.11 with WebRTC, recording and AI streaming.
- No trustworthy figure for typical PBX-fraud loss per small business.
