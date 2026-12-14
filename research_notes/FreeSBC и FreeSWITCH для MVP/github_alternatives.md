# Open-source GitHub projects as a base or components for a Dialpad-like cloud phone / sales dialer

**Method.** Snapshot taken 2026-12-13/14. Stars, language and archived flag come from the GitHub search API. "Last commit" is the newest entry in the default branch's `commits.atom`; "release" is the newest entry in `releases.atom` (may be a tag, pre-release or nightly). Licences come from the LICENSE/COPYING file or source headers. Features come from READMEs, docs and file trees. Nothing was installed or run, so feature claims are the projects' own unless stated. None of the projects in the tables is archived. Licence notes are engineering reading, not legal advice.

To re-check any row: `https://github.com/<repo>`, `/commits.atom`, `/releases.atom`, `/blob/HEAD/LICENSE`.

## Shortlist: which are genuinely worth using, for which job, and which to avoid?

### Takeaway
No project found is a finished, permissively licensed, multi-tenant, browser-only sales phone. The best fit is to own the app (tenants, UI, dialer, dashboard) and reuse **FreeSWITCH** (calls, queues, recording), **JsSIP** (browser phone) and **faster-whisper or a hosted STT API** (transcripts). **FS PBX** is the one ready-made multi-tenant base worth a trial. **FreeSBC** fits the edge job but is three months old, so pilot it with a fallback. Avoid VICIdial, GOautodial and Browser-Phone as a closed-SaaS base, and do not assume self-hosted jambonz is free.

### Cited Findings
| Pick | Job | Why | Main catch |
|---|---|---|---|
| 1. [FreeSWITCH](https://github.com/signalwire/freeswitch) | Call engine: click-to-call, ring-all, queues, recording, voicemail | Core is [MPL 1.1](https://github.com/signalwire/freeswitch/blob/master/LICENSE); v1.11.5 released 2026-12-08; [mod_callcenter](https://github.com/signalwire/freeswitch/blob/master/src/mod/applications/mod_callcenter/mod_callcenter.c) has `ring-all`, `ring-progressively`, `longest-idle-agent`, `round-robin` | Engine only, no product UI or tenant model. Official packages [need a SignalWire access token](https://developer.signalwire.com/freeswitch/FreeSWITCH-Explained/Installation/Linux/Debian_67240088/) |
| 2. [JsSIP](https://github.com/versatica/JsSIP) | Browser softphone library | [MIT](https://github.com/versatica/JsSIP/blob/master/LICENSE.md); GitHub and [npm](https://registry.npmjs.org/jssip) both at 3.14.2, published 2026-12-11 | Library only; you build the phone UI |
| 3. [FS PBX](https://github.com/nemerald-voip/fspbx) | Trial as the admin/PBX base instead of writing one | [Multi-tenant, white-label](https://www.fspbx.com/); recording, SMS, basic dialer, basic queue, transcription all present in repo; v2.3.8 on 2026-12-13 | Contact Center live module is [premium](https://github.com/nemerald-voip/fspbx#premium-modules); no browser softphone found; licence is mixed (see platforms section) |
| 4. [FreeSBC](https://github.com/rasonyang/freesbc) | SIP/WebRTC edge in front of FreeSWITCH | Apache-2.0, one Go binary; relays browser DTLS-SRTP to plain RTP | Repo created 2026-09-10, v0.9.6, state in memory, [no clustering or transcoding](https://github.com/rasonyang/freesbc#not-in-scope) |
| 5. [faster-whisper](https://github.com/SYSTRAN/faster-whisper) | Post-call transcription | MIT, 27,485 stars | Needs your own compute; last release 2025-10-31 |

**Read and borrow from, rather than adopt:** [ai-native-callcenter](https://github.com/rasonyang/ai-native-callcenter) (Apache-2.0: FreeSWITCH + mod_callcenter + browser agent desk + wallboard, but single-tenant), [matthewdonsemail-lab/dialer](https://github.com/matthewdonsemail-lab/dialer) (MIT power dialer, tied to Telnyx and Twenty CRM), [OpenDialer](https://github.com/cyberkyd01/OpenDialer) (MIT, 3 stars, 5 commits).

**Popular but avoid for this scenario**
| Project | Reason |
|---|---|
| VICIdial | [AGPLv2 per its own project page](https://www.vicidial.org/vicidial.php); modified network-facing code must be offered to users |
| GOautodial v4 | [README says AGPLv2](https://github.com/goautodial/v4.0), [code headers say AGPLv3-or-later](https://github.com/goautodial/v4.0/blob/master/index.php), no LICENSE file found, no releases; built on VICIdial |
| InnovateAsterisk Browser-Phone | AGPL-3.0; last commit 2024-11-05; [v4 development moves to the commercial Siperb service](https://github.com/InnovateAsterisk/Browser-Phone) |
| jambonz self-hosted | Repos are MIT, but [self-hosted systems require a licence key](https://docs.jambonz.org/self-hosting/licensing); [$7 per session per month](https://jambonz.org/pricing) |
| Fonoster | 8,187 stars, MIT, but the README [warns of breaking changes and instability](https://github.com/fonoster/fonoster) and positions it as an AI phone-answering platform |
| FreePBX | GPLv3 modules; a single-organisation admin GUI over Asterisk, not a SaaS tenant model (second half is inference) |
| LiveKit / Pipecat as the phone system | Built for real-time AI/media sessions; no PBX, queue or voicemail features in the docs read |

### Inferences
- Scale does not decide the choice. Thirteen agents means roughly 13 simultaneous conversations (about 26 call legs), plus ringing calls. Every maintained engine here should handle that on one modest server, so benchmarks of thousands of calls are irrelevant.
- A separate SBC is optional on day one. FreeSWITCH can face the internet with carrier-IP firewall rules, WSS and TURN. FreeSBC or Kamailio + rtpengine becomes more valuable once remote agents from several customers connect.
- With 81% outbound, the valuable part is a click-to-call and power-dial flow: one agent, next lead, disposition, log. That is ordinary application code and needs no predictive engine. Predictive dialing with 13 agents adds abandoned-call compliance risk for little gain.
- Suggested order for one developer: FreeSWITCH + JsSIP + own app first; a 1–2 day FS PBX trial before writing PBX admin screens; add the SBC before onboarding a second customer.

### Gaps
- No load, audio-quality or security test was done on any project.
- A lawyer should confirm the MPL 1.1 and AGPL readings before the product is sold.

## Platforms / PBX

### Takeaway
FreeSWITCH-based options suit a closed SaaS best. FS PBX and FusionPBX are the real multi-tenant candidates; IvozProvider is multi-tenant but GPLv3 and built for telephony providers. Most newer projects are single-tenant or commercially split.

### Cited Findings
| Repo | Licence (file) | Stars | Last commit | Latest release | Lang | Multi-tenant |
|---|---|---|---|---|---|---|
| [signalwire/freeswitch](https://github.com/signalwire/freeswitch) | MPL 1.1 core, mixed third-party | 5,366 | 2026-12-08 | v1.11.5, 2026-12-08 | C | Build it yourself (domains) |
| [asterisk/asterisk](https://github.com/asterisk/asterisk) | GPLv2 or commercial | 3,760 | 2026-12-10 | certified-22.8-cert6, 2026-11-20 | C | Build it yourself |
| [fusionpbx/fusionpbx](https://github.com/fusionpbx/fusionpbx) | MPL 1.1 in file headers; no LICENSE file found | 1,108 | 2026-12-13 | 5.6.5, 2026-09-24 | PHP | [Yes, domain-based](https://www.fusionpbx.com/) |
| [nemerald-voip/fspbx](https://github.com/nemerald-voip/fspbx) | Apache-2.0 | 277 | 2026-12-13 | v2.3.8, 2026-12-13 | PHP/Vue | [Yes](https://www.fspbx.com/docs/intro) |
| [wazo-platform/wazo-calld](https://github.com/wazo-platform/wazo-calld) (one of many repos) | GPL-3.0 | 35 | 2026-12-11 | wazo-26.11, 2026-11-16 | Python | Not verified |
| [FreePBX/core](https://github.com/FreePBX/core), [framework](https://github.com/FreePBX/framework) | GPL-3.0 | 197 / 77 | 2026-12-08 / 12-01 | 17.0.19 / 18.0.1.6, Dec 2026 | PHP | None found |
| [irontec/ivozprovider](https://github.com/irontec/ivozprovider) | GPL-3.0 | 229 | 2026-12-11 | v4.8.0, 2026-09-03 | PHP | [Yes: brands, companies, users](https://github.com/irontec/ivozprovider) |
| [mikopbx/Core](https://github.com/mikopbx/Core) | GPL-3.0 | 603 | 2026-12-13 | 2026.10.12 nightly, 2026-11-27 | PHP | Not stated ("for small business") |
| [jambonz-feature-server](https://github.com/jambonz/jambonz-feature-server) | MIT file, paid key to run | 104 | 2026-12-08 | v0.9.15, 2026-10-23 | JS | Not verified |
| [fonoster/fonoster](https://github.com/fonoster/fonoster) | MIT | 8,187 | 2026-12-10 | v0.69.0, 2026-12-10 | TS | [Yes, per README](https://github.com/fonoster/fonoster) |
| [restsend/rustpbx](https://github.com/restsend/rustpbx) | MIT core, commercial editions | 876 | 2026-12-13 | 0.5.2, 2026-12-13 | Rust | None found in README |
| [MonoSIP/MonoSIP](https://github.com/MonoSIP/MonoSIP) | MIT | 43 | 2026-12-02 | 1.10.0, 2026-11-28 | TS | None found; "company PBX", ~20 extensions |
| [custompbx/custompbx](https://github.com/custompbx/custompbx) | MIT | 126 | 2026-12-01 | v0.4.0, 2026-12-01 | Go/Angular | Not verified |
| [somleng/somleng](https://github.com/somleng/somleng) | MIT | 102 | 2026-11-27 | none | Ruby | CPaaS; tenancy not verified |
| [ictpbx-community-edition](https://github.com/ictinnovations/ictpbx-community-edition) | MPL-2.0 | 25 | 2026-12-11 | v1.2.1, 2026-09-19 | PHP | [No; only the paid SP Edition](https://github.com/ictinnovations/ictpbx-community-edition) |
| [qfiber/q-pbx](https://github.com/qfiber/q-pbx) | AGPL-3.0 | 34 | 2026-12-13 | none; repo created 2026-11-27 | Elixir | Claimed in description |

**Feature coverage found** (blank = not found or not checked, not proof of absence)
| Project | Click-to-call | Ring-all | Queues | Recording | Voicemail | SMS | Transcription | Dialer | Live view |
|---|---|---|---|---|---|---|---|---|---|
| FreeSWITCH | via API | yes | yes | yes | yes | | streaming via modules | | build it |
| FusionPBX | [app](https://github.com/fusionpbx/fusionpbx/tree/master/app/click_to_call) | yes | [yes](https://docs.fusionpbx.com/en/latest/applications/call_center.html) | [yes](https://github.com/fusionpbx/fusionpbx/tree/master/app/call_recordings) | [yes](https://www.fusionpbx.com/) | [messages app](https://github.com/fusionpbx/fusionpbx-app-messages) | [transcribe app](https://github.com/fusionpbx/fusionpbx-app-transcribe) | [broadcast only](https://github.com/fusionpbx/fusionpbx/tree/master/app/call_broadcast) | [call center active](https://github.com/fusionpbx/fusionpbx/tree/master/app/call_center_active) |
| FS PBX | [service](https://github.com/nemerald-voip/fspbx/blob/main/app/Services/ClickToDialService.php) (desk-phone oriented) | ring groups | basic queue | yes | yes | yes | [AssemblyAI + OpenAI summaries](https://www.fspbx.com/blog/FSPBX-Version-1-1-0-AI-Transcriptions/) | [basic campaigns](https://github.com/nemerald-voip/fspbx/blob/main/app/Services/BasicDialerService.php) | active calls free; contact-center wallboard premium |
| MonoSIP | [REST originate](https://github.com/MonoSIP/MonoSIP/blob/HEAD/docs/FEATURES.md) | yes | yes | yes | yes | | | | yes, plus spy/whisper |
| RustPBX | [API](https://github.com/restsend/rustpbx) | | queue addon | yes | | | offline (SenseVoice) | | wallboard in paid edition |

Licence details that matter:
- **FS PBX is not purely Apache-2.0.** The README says Apache-2.0 and that it began as a FusionPBX fork. Its [installer downloads a FusionPBX release](https://github.com/nemerald-voip/fspbx/blob/main/install/install-fspbx.sh) from `nemerald-voip/fusionpbx`, and [FusionPBX files carry MPL 1.1 headers](https://github.com/fusionpbx/fusionpbx/blob/master/index.php).
- **FS PBX browser phone:** no softphone or WebRTC page appeared in the [pages tree](https://github.com/nemerald-voip/fspbx/tree/main/resources/js/Pages); there is a settings page for the third-party Ringotel app.
- **FusionPBX browser phone:** a separate [WebRTC phone app](https://github.com/fusionpbx/fusionpbx-app-phone) exists (5 stars; GitHub detects no licence).
- **Asterisk:** GPLv2, but Sangoma's LICENSE [states that apps controlling it over AMI, AGI or ARI need not be GPL](https://github.com/asterisk/asterisk/blob/master/LICENSE), and grants a licence for that use in case a court disagrees.
- **jambonz:** trial is [30 days, 10 concurrent sessions](https://docs.jambonz.org/self-hosting/licensing), non-production. Self-hosted is [$7/session/month or $2,000 unlimited; cloud is $8/session with a 5-session minimum](https://jambonz.org/pricing). [Extended free licences exist for pre-revenue startups](https://docs.jambonz.org/self-hosting/overview).
- **RustPBX:** agents, skill groups, ACD and wallboards are in the [Contact Center edition, which needs a licence key](https://github.com/restsend/rustpbx#editions); [commercial addons live in separate repos](https://github.com/restsend/rustpbx/blob/HEAD/src/addons/README.md).

### Inferences
- Running MPL 1.1 software on your own server is not normally treated as distributing it, so a closed SaaS around unmodified FreeSWITCH looks workable. Keep your code in separate files and processes. MPL 1.1 defines "Commercial Use" as distribution "or otherwise making the Covered Code available", so have counsel confirm if you modify it.
- GPL (Asterisk, FreePBX, Ivoz) permits server-side SaaS use, but shipping an on-premise version or an appliance would trigger source obligations.
- FreeSWITCH vs Asterisk is close at this size. FreeSWITCH gets the edge for its tenant-friendly domains and the FS PBX, FusionPBX and ai-native-callcenter code around it. A developer who already knows Asterisk could reasonably choose that with ARI.
- jambonz at about 15–20 concurrent sessions would be roughly $105–140/month, which is affordable. The objection is licence dependence and fit (voice-AI CPaaS), not price. How jambonz counts a session was not checked.

### Gaps
- FS PBX premium module prices were not found.
- Wazo's multi-tenancy, queue and SMS features could not be read from its site; only repo data is verified.
- The SignalWire stack beyond FreeSWITCH was not assessed.

## SBC / proxy / media

### Takeaway
Kamailio + rtpengine is the proven route but takes real SIP expertise. FreeSBC is far simpler for one FreeSWITCH box but young. LibreSBC is the middle option. At 13 agents none is strictly required at launch.

### Cited Findings
| Repo | Licence | Stars | Last commit | Release | Lang | Role |
|---|---|---|---|---|---|---|
| [kamailio/kamailio](https://github.com/kamailio/kamailio) | GPL (COPYING) | 3,022 | 2026-12-13 | 6.0.9, 2026-12-01 | C | SIP proxy/registrar |
| [OpenSIPS/opensips](https://github.com/OpenSIPS/opensips) | GPL (COPYING) | 1,559 | 2026-12-11 | 4.0.3, 2026-10-28 | C | Same class |
| [sipwise/rtpengine](https://github.com/sipwise/rtpengine) | GPL-3.0 | 1,017 | 2026-12-10 | mr26.3.1.6, 2026-12-11 | C (GitHub labels Perl) | [RTP relay, ICE, DTLS-SRTP to RTP](https://github.com/sipwise/rtpengine) |
| [drachtio/drachtio-server](https://github.com/drachtio/drachtio-server) | MIT | 340 | 2026-12-08 | v0.9.14, 2026-12-01 | C++ | SIP server scripted from Node.js |
| [hnimminh/libresbc](https://github.com/hnimminh/libresbc) | MIT | 498 | 2026-10-31 | v1.0.1, 2026-04-11 | Python | SBC [built on Kamailio and FreeSWITCH](https://github.com/hnimminh/libresbc) |
| [rasonyang/freesbc](https://github.com/rasonyang/freesbc) | Apache-2.0 | 499 | 2026-12-13 | v0.9.6, 2026-12-12 | Go | SIP/WebRTC edge proxy |
| [dOpensource/dsiprouter](https://github.com/dOpensource/dsiprouter) | Apache-2.0 | 238 | 2026-11-26 | 0.794, 2026-11-26 | Shell | Kamailio GUI |
| [fonoster/routr](https://github.com/fonoster/routr) | MIT | 1,746 | 2026-12-07 | v3.1.2, 2026-11-19 | Go | Programmable SIP server |
| [mwolff44/pk-sbc](https://github.com/mwolff44/pk-sbc) | AGPL-3.0 | 116 | push 2026-10-06 | not checked | Shell | Kamailio + RTPEngine SBC |
| [meetecho/janus-gateway](https://github.com/meetecho/janus-gateway) | GPL-3.0 | 9,220 | 2026-12-11 | v1.4.5, 2026-11-30 | C | General WebRTC server |

- **FreeSBC limits:** codecs are [PCMU, PCMA and Opus passthrough; no common codec means a 488](https://github.com/rasonyang/freesbc/blob/HEAD/docs/edge.md). It is [not a registrar or B2BUA, has no clustering, and keeps all state in memory](https://github.com/rasonyang/freesbc#not-in-scope). A renewed TLS certificate [needs a restart](https://github.com/rasonyang/freesbc/blob/HEAD/docs/edge.md).
- **FreeSBC performance** (5,000 concurrent calls on 4 vCPU) is [the author's own benchmark](https://github.com/rasonyang/freesbc#performance), not independently checked.
- **FreeSBC maintenance:** three contributors account for most commits (463, 169, 69), per the [contributors API](https://api.github.com/repos/rasonyang/freesbc/contributors).
- **dSIPRouter open-core catch:** the licence is Apache-2.0, but [WebRTC proxy and Teams routing require a paid Core Subscription](https://github.com/dOpensource/dsiprouter). WebRTC is the feature this product needs.

### Inferences
- FreeSBC has no transcoding, so configure FreeSWITCH and browsers to share PCMU or Opus; FreeSWITCH can then transcode toward the carrier.
- GPL on Kamailio and rtpengine is low risk here: they run as separate server processes and talk over network protocols.
- Janus adds a second media server without solving anything FreeSWITCH's own WebRTC does not.

### Gaps
- No independent production reports on FreeSBC were looked for or found.
- LibreSBC's browser/WebRTC support was not verified.

## Browser softphone

### Takeaway
Use JsSIP and build a small custom UI. SIP.js is a sound MIT alternative with slower releases. Ready-made phones are either AGPL or stale.

### Cited Findings
| Repo | Licence | Stars | Last commit | Release | Note |
|---|---|---|---|---|---|
| [versatica/JsSIP](https://github.com/versatica/JsSIP) | MIT | 2,619 | 2026-12-11 | 3.14.2, 2026-12-11 | GitHub shows no detected licence, but LICENSE.md is MIT |
| [onsip/SIP.js](https://github.com/onsip/SIP.js) | MIT | 2,112 | 2026-06-15 | 0.21.3 tag, 2025-03-24 | [npm "latest" is 0.21.2 from 2022-10-27](https://registry.npmjs.org/sip.js) |
| [gmaruzz/saraphone](https://github.com/gmaruzz/saraphone) | MPL-2.0 | 189 | 2024-06-24 | v_0_4, 2020-05-07 | Bundles [SIP.js 0.7.8 (2014–2017)](https://github.com/gmaruzz/saraphone/blob/HEAD/js/sip.js) |
| [InnovateAsterisk/Browser-Phone](https://github.com/InnovateAsterisk/Browser-Phone) | AGPL-3.0 | 675 | 2024-11-05 | none | Asterisk-oriented; successor is commercial |
| [rasonyang/web-sip-phone](https://github.com/rasonyang/web-sip-phone) | Apache-2.0 | 9 | push 2026-12-01 | not checked | Chrome extension; [uses a pinned SIP.js fork; explicitly not a softphone](https://github.com/rasonyang/web-sip-phone) |
| [vicimikec/ViciPhone](https://github.com/vicimikec/ViciPhone) | AGPL-3.0 | 37 | push 2023-03-02 | not checked | For VICIdial |
| [team-telnyx/webrtc](https://github.com/team-telnyx/webrtc) | MIT | 56 | 2026-12-11 | 3.0.0-beta.0, 2026-12-11 | Tied to the Telnyx carrier |
| [CONNXTA/cloudsip.app](https://github.com/CONNXTA/cloudsip.app) | LICENSE file has an unresolved merge conflict | 28 | 2026-11-22 | none | Avoid until the licence is clear |

- **JavaScript sent to the browser counts as distribution.** The FSF says GPL programs delivered to users when they visit a site [must have their source released to those users](https://www.gnu.org/licenses/gpl-faq.html#UnreleasedMods).

### Inferences
- Because of that, browser code needs stricter licence hygiene than server code: prefer MIT, BSD or Apache. SaraPhone (MPL-2.0) would require publishing changes to its own files only.
- A web-sip-phone style extension keeps the call alive across page reloads, which is useful later; a persistent single-page app is simpler for the first version.

### Gaps
- JsSIP was not tested against current Chrome, FreeSWITCH or FreeSBC. FreeSBC's docs mention sip.js compatibility; JsSIP was not seen mentioned in the parts read.

## Dialers / contact centre

### Takeaway
There is no mature, permissively licensed, agent-driven sales dialer. VICIdial is the functional benchmark but AGPL. Build a power dialer and use the small MIT projects as design references.

### Cited Findings
| Project | Licence | Stars | Last commit | Release | Multi-tenant | What it covers |
|---|---|---|---|---|---|---|
| [VICIdial](https://www.vicidial.org/vicidial.php) (SVN, not GitHub) | AGPLv2 | n/a | not verified | site links SVN rev 3344 (2021) plus nightly trunk | not verified | [Inbound, outbound, blended; preview, manual and predictive; recording; DNC; time-zone rules; callbacks; real-time reports](https://www.vicidial.org/vicidial.php) |
| [goautodial/v4.0](https://github.com/goautodial/v4.0) | AGPL, version inconsistent | 149 | 2026-07-29 | none | not verified | Web UI over VICIdial + Asterisk |
| [rasonyang/ai-native-callcenter](https://github.com/rasonyang/ai-native-callcenter) | Apache-2.0 | 1,003 | 2026-12-13 | v0.9.8, 2026-12-12 | [No: "Single tenant: no tenant_id anywhere"](https://github.com/rasonyang/ai-native-callcenter/blob/HEAD/AGENTS.md) | Click-to-dial, queues, recording, live and post-call transcripts, DNC, callbacks, wallboard, listen/whisper/barge |
| [matthewdonsemail-lab/dialer](https://github.com/matthewdonsemail-lab/dialer) | MIT | 18 | 2026-10-25 | none | via Twenty workspaces (not verified) | Agent power dialing, browser phone, recording, transcript, AI summary and score |
| [cyberkyd01/OpenDialer](https://github.com/cyberkyd01/OpenDialer) | MIT | 3 | 2026-10-26 | none | not verified | Manual, preview and progressive dialing; SIP.js phone; DNC; calling hours; wallboard |
| [ictinnovations/ictdialer](https://github.com/ictinnovations/ictdialer) | GPL-3.0 | 129 | 2026-11-25 | 2.1.0, 2026-11-13 | "multi-user" | [Voice and fax broadcasting](https://github.com/ictinnovations/ictdialer), not agent selling |
| [caoliang1918/contact-center](https://github.com/caoliang1918/contact-center) | GPL-3.0 | 655 | 2025-03-10 | none | not verified | Chinese-language FreeSWITCH platform; stale |
| [lihaiya/freeipcc](https://github.com/lihaiya/freeipcc) | Apache-2.0 | 134 | 2026-11-24 | none | not verified | Chinese-language FreeSWITCH/LLM contact centre |
| [6t9xstar/Open-Cold-Dialer](https://github.com/6t9xstar/Open-Cold-Dialer) | none | 17 | 2026-11-04 | v1.0.0 | n/a | Not really open source: [code is "sent by email"](https://github.com/6t9xstar/Open-Cold-Dialer) |

- **AGPL consequence:** if you modify an AGPL program, you must [offer its source to everyone who uses it over a network](https://www.gnu.org/licenses/agpl-3.0.txt) (section 13). The FSF says this [applies to a company running a modified version on a website](https://www.gnu.org/licenses/gpl-faq.html#UnreleasedModsAGPL).
- **ai-native-callcenter campaigns are bot-only:** a campaign call [is never transferred to a person](https://github.com/rasonyang/ai-native-callcenter#outbound-calls), so it is not a human sales dialer. It was created 2026-08-11 and one contributor made 1,771 of the commits counted ([API](https://api.github.com/repos/rasonyang/ai-native-callcenter/contributors)). Its interface is English and Chinese only.
- **ai-native-callcenter and FreeSBC share one owner** (`rasonyang`), so adopting both concentrates risk on one young maintainer.
- **matthewdonsemail-lab/dialer dependency:** it stores everything in [Twenty CRM, which is mostly AGPLv3 with some commercial files](https://github.com/twentyhq/twenty/blob/HEAD/LICENSE). The dialer itself is MIT.
- **Topic search is noisy:** `topic:predictive-dialer` returned only [21 repos](https://github.com/topics/predictive-dialer), mostly connectors or student work; `topic:sbc` is mostly single-board computers.

### Inferences
- Running VICIdial unmodified, with your own app calling its API, carries lighter obligations than modifying it. But a sellable product would need UI changes, which brings section 13 into play.
- ai-native-callcenter is the closest architectural match to the planned stack. Retrofitting tenancy into a schema that has none is a large job, so reading it for patterns (ESL handling, queue config in the database, event stream) is better value than forking.

### Gaps
- VICIdial's current SVN revision and last commit date were not confirmed first-hand. The project forum had developer posts dated 2026-12-10.
- Star authenticity for the fast-growing `rasonyang` repos could not be checked (GitHub API limit reached).

## AI / voice (live transcription and summaries only)

### Takeaway
Start with post-call transcription of recordings, which needs no media streaming. For live captions, stream audio out of FreeSWITCH; check that module's licence carefully. LiveKit and Pipecat are excellent but solve a different problem.

### Cited Findings
| Repo | Licence | Stars | Last commit | Release | Use here |
|---|---|---|---|---|---|
| [SYSTRAN/faster-whisper](https://github.com/SYSTRAN/faster-whisper) | MIT | 27,485 | 2026-11-12 | 1.2.1, 2025-10-31 | Post-call transcripts |
| [ggml-org/whisper.cpp](https://github.com/ggml-org/whisper.cpp) | MIT | 56,149 | 2026-12-11 | v1.9.6, 2026-11-30 | CPU/edge variant |
| [m-bain/whisperX](https://github.com/m-bain/whisperX) | BSD-2-Clause | 26,770 | 2026-11-21 | 3.8.7rc1, 2026-06-26 | Whisper variant; not assessed further |
| [livekit/livekit](https://github.com/livekit/livekit) | Apache-2.0 | 22,673 | 2026-12-13 | v1.14.0, 2026-12-10 | Media server |
| [livekit/sip](https://github.com/livekit/sip) | Apache-2.0 | 515 | 2026-12-11 | v1.28.0, 2026-12-08 | SIP-to-room bridge |
| [livekit/agents](https://github.com/livekit/agents) | Apache-2.0 | 15,585 | 2026-12-12 | 1.9.2, 2026-12-10 | AI agents; has a [multi-user transcriber example](https://github.com/livekit/agents) |
| [pipecat-ai/pipecat](https://github.com/pipecat-ai/pipecat) | BSD-2-Clause | 17,778 | 2026-12-12 | v1.18.0, 2026-12-05 | Voice-AI pipelines; [Twilio, Telnyx, Plivo and Genesys connectors](https://github.com/pipecat-ai/pipecat) |
| [amigniter/mod_audio_stream](https://github.com/amigniter/mod_audio_stream) | AGPL-3.0 since v1.0.1 | 244 | 2026-12-11 | commercial v1.1.0, 2026-12-05 | FreeSWITCH audio to WebSocket |
| [wiringai/mod_earshot](https://github.com/wiringai/mod_earshot) | MIT | 75 | push 2026-11-30 | not checked | Same job, permissive licence |

- **mod_audio_stream:** the AGPL applies [from v1.0.1, with a linking exception for FreeSWITCH](https://github.com/amigniter/mod_audio_stream#license); older releases keep their earlier terms and a commercial licence is sold. It can [send stereo, with caller and callee on separate channels](https://github.com/amigniter/mod_audio_stream), which suits agent/customer transcripts.
- **livekit/sip scope:** the README lists [dial in, dial out, digest auth and DTMF](https://github.com/livekit/sip), and the service needs Redis and a LiveKit server.

### Inferences
- Record calls in stereo (agent on one channel, customer on the other). That gives speaker separation without a diarization model.
- At about 22,000 minutes a month, a hosted STT API may be cheaper in developer time than running GPUs. Pricing was outside this scope.
- An unmodified AGPL module running beside FreeSWITCH has limited obligations, but mod_earshot (MIT) avoids the question if it proves stable.

### Gaps
- mod_earshot was found through topic search only; its code, maturity and channel handling were not reviewed.
- No transcription accuracy on 8 kHz phone audio was tested.
