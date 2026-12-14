# Two products named "FreeSBC": rasonyang/freesbc and TelcoBridges FreeSBC/ProSBC

Checked 2026-12-14. Repo facts come from a read-only clone at commit 64b394d (2026-12-13) and the GitHub API. No repo code was built or run, so features and performance are "as documented / as seen in source", not tested by us.

## What is rasonyang/freesbc, and what is its real maturity?

### Takeaway
A real, unusually well-tested and documented open-source (Apache-2.0) SIP/WebRTC edge proxy in Go, meant to sit in front of a private FreeSWITCH or Asterisk. It is also under 3 months old in public, pre-1.0, essentially a one-person project, and no independent production users were found. Suitable for a lab or a guarded pilot; not yet something to rest a customer's only phone line on.

### Cited Findings

**Identity and activity**
- "An open-source SIP/WebRTC edge proxy": one static Go binary, one YAML file, no database, no external media process. FreeSWITCH/Asterisk stays on a private LAN and talks only to FreeSBC — [README](https://github.com/rasonyang/freesbc/blob/main/README.md)
- License Apache-2.0 — [LICENSE](https://github.com/rasonyang/freesbc/blob/main/LICENSE)
- GitHub repo created 2026-09-10, last push 2026-12-13; 499 stars, 67 forks, 20 watchers, 21 open issues (the API count includes PRs); not a fork, not archived — [GitHub API](https://api.github.com/repos/rasonyang/freesbc)
- 720 commits; first commit 2026-07-15. By month: Jul 169, Aug 3, Sep 145, Oct 244, Nov 80, Dec 79 (to the 13th) — [commits](https://github.com/rasonyang/freesbc/commits/main)
- 27 releases in 12 weeks, v0.1.0 (2026-09-20) to v0.9.6 (2026-12-12). No 1.0. Release assets show only tens to about 150 downloads each (v0.9.5: 141; v0.9.6: 42), summed over all files — [releases](https://github.com/rasonyang/freesbc/releases)
- Contributors by commits: rasonyang 463, yangxionghui 169, claude 69, sanketpatel32 11, aicc2025 3, two others with 1 each — [contributors API](https://api.github.com/repos/rasonyang/freesbc/contributors)
- 69 commits are authored by "Claude" and dozens more carry a Claude co-author trailer; the repo ships AGENTS.md/CLAUDE.md — [AGENTS.md](https://github.com/rasonyang/freesbc/blob/main/AGENTS.md)
- 234 issues in total. Of the 100 returned by search, 94 were opened by rasonyang and 6 by aicc2025 — [issues](https://github.com/rasonyang/freesbc/issues?q=is%3Aissue)

**Architecture**
- Signalling uses the sipgo library; ICE/DTLS/SRTP use Pion primitives (not pion PeerConnection) — [go.mod](https://github.com/rasonyang/freesbc/blob/main/go.mod), [webrtcleg.go](https://github.com/rasonyang/freesbc/blob/main/internal/media/webrtcleg.go)
- It is a proxy, not a B2BUA, not a registrar, does no transcoding and no clustering; state is in memory. The switch owns users, carrier accounts, failover, routing, CDRs, toll-fraud rules and call limits — [edge.md scope and non-goals](https://github.com/rasonyang/freesbc/blob/main/docs/edge.md)
- The design changed fundamentally once already: v0.1.0 shipped a trunk B2BUA plane; v0.2.0, three weeks later, removed it and is "not configuration-compatible" — [v0.2.0 notes](https://github.com/rasonyang/freesbc/releases/tag/v0.2.0)

**Feature check**

| Feature | Status | Source |
|---|---|---|
| SIP UDP/TCP/TLS, WS/WSS to clients | Yes | [README](https://github.com/rasonyang/freesbc/blob/main/README.md) |
| WebRTC | Yes: ICE-Lite + DTLS-SRTP terminated, plain RTP to the switch. No TURN or full ICE; no ICE restart or re-keying | [edge.md](https://github.com/rasonyang/freesbc/blob/main/docs/edge.md), [webrtcleg.go](https://github.com/rasonyang/freesbc/blob/main/internal/media/webrtcleg.go) |
| SRTP | SDES-SRTP to clients/carriers, opt-in. Leg to the switch is always plain RTP | [edge.md](https://github.com/rasonyang/freesbc/blob/main/docs/edge.md) |
| Registration | Forwards REGISTER to the switch; holds no credentials | [README](https://github.com/rasonyang/freesbc/blob/main/README.md) |
| Topology hiding | Yes, with gaps: Call-ID, auth realm, NOTIFY/MESSAGE bodies pass through | [edge.md](https://github.com/rasonyang/freesbc/blob/main/docs/edge.md) |
| Rate limiting / bans | Per-IP limits, scanner detection, REGISTER brute-force bans. Bans are in memory and there is no operator unban | [shield.go](https://github.com/rasonyang/freesbc/blob/main/internal/shield/shield.go), [design.md 14](https://github.com/rasonyang/freesbc/blob/main/docs/design.md) |
| NAT | Latching; host behind 1:1 NAT supported since v0.8.0 | [v0.8.0](https://github.com/rasonyang/freesbc/releases/tag/v0.8.0) |
| HA | Two independent nodes with no shared state; calls on a lost node can drop. Floating-IP active/standby unsupported | [two-node.md](https://github.com/rasonyang/freesbc/blob/main/docs/two-node.md) |
| Monitoring | WebUI, REST API, Prometheus, HOMER mirror | [README](https://github.com/rasonyang/freesbc/blob/main/README.md) |

**Testing and docs (strong for its age)**
- About 59,000 lines of Go test code against about 36,000 lines of non-test Go (own line count of the clone) — [repo](https://github.com/rasonyang/freesbc)
- CI runs tests with the race detector, vet, govulncheck and installer tests; a separate workflow fuzzes — [ci.yml](https://github.com/rasonyang/freesbc/blob/main/.github/workflows/ci.yml), [soak.yml](https://github.com/rasonyang/freesbc/blob/main/.github/workflows/soak.yml). All check runs on the 2026-12-13 head commit reported success — [check-runs API](https://api.github.com/repos/rasonyang/freesbc/commits/64b394d/check-runs)
- Real-browser WebRTC is covered by a manual runbook, because it is "what the unit tests cannot" cover — [webrtc-dtls.md](https://github.com/rasonyang/freesbc/blob/main/docs/smoke/webrtc-dtls.md)
- Author-run benchmark on 4 vCPU/8 GiB (v0.5.0): 5,000 concurrent G.711 calls; 8 h at 3,500 concurrent, 432,000 calls, 0 failed. WebRTC was shown only to 600+ concurrent calls (generator-limited). The figures are self-reported — [performance.md](https://github.com/rasonyang/freesbc/blob/main/docs/performance.md)
- IPv6 "is not tested end to end"; a real carrier's failover behaviour was not exercised, only simulators — [edge.md](https://github.com/rasonyang/freesbc/blob/main/docs/edge.md), [two-node.md](https://github.com/rasonyang/freesbc/blob/main/docs/two-node.md)

**Security posture**
- Positives: checksums signed with cosign/Sigstore, a documented threat model, and fast dependency fixes — [release.yml](https://github.com/rasonyang/freesbc/blob/main/.github/workflows/release.yml), [design.md 14](https://github.com/rasonyang/freesbc/blob/main/docs/design.md)
- No SECURITY.md in the repo, and the public advisories endpoint returned an empty list — [repo](https://github.com/rasonyang/freesbc), [advisories API](https://api.github.com/repos/rasonyang/freesbc/security-advisories)
- Serious fixes are very recent:
  - v0.9.0 (2026-12-01): remote out-of-memory crash through a ws/wss listener (GO-2026-6940, in a dependency) — [v0.9.0](https://github.com/rasonyang/freesbc/releases/tag/v0.9.0)
  - v0.9.6 (2026-12-12): dependency and Go updates fixing 12 advisories that govulncheck reported as reachable — [v0.9.6](https://github.com/rasonyang/freesbc/releases/tag/v0.9.6)
  - Issue #402 (opened 2026-12-09, now closed): any datagram could take the first media latch on a plain-RTP leg, and ports were predictable, so a probe could receive call audio — [#402](https://github.com/rasonyang/freesbc/issues/402)
  - v0.7.2: a crafted SDP could steer media at the private LAN or a third party — [v0.7.2](https://github.com/rasonyang/freesbc/releases/tag/v0.7.2)
- Documented trust gaps left to the operator: carriers are identified by source IP only, forgeable over UDP; in the single-IP layout a forged switch address bypasses the shield — [design.md 14.2](https://github.com/rasonyang/freesbc/blob/main/docs/design.md)

**Open issues that matter for a browser call-centre app**
- A browser that vanishes mid-call leaves the call up until a 5-minute silence watchdog — [#407, open](https://github.com/rasonyang/freesbc/issues/407)
- A renewed TLS certificate is applied only by a restart, which drops registrations and calls — [#403, open](https://github.com/rasonyang/freesbc/issues/403)
- Repeated failures from one IP can ban every device behind that office NAT (defaults: more than 50 failed TLS handshakes in 5 min or 30 in an hour) — [edge.md](https://github.com/rasonyang/freesbc/blob/main/docs/edge.md)

### Inferences
- Bus factor is about one. "rasonyang" and "yangxionghui" are very likely the same person (matching name in commit metadata), giving roughly 88% of commits. Not confirmed by the author.
- Engineering discipline looks genuine, but the issue tracker is mostly the author's own audit list, not user reports. Little field exposure means interop bugs with US carriers and real office networks are probably undiscovered.
- Capacity is irrelevant here: about 13 agents is tens of media sessions at most, far below the claimed limits. The risks are maturity, support and operations.
- If used: pin a version, read every release's behaviour changes, automate restarts for certificate renewal outside hours, run two nodes, and keep a fallback path (e.g. carrier failover to mobile numbers).

### Gaps
- No independent review, Reddit/HN thread or named production deployment was found in one search. Absence of evidence, not proof there are none.
- Star authenticity was not examined.
- No code audit was done; only selected files were read (shield, WebRTC leg, docs, CI).

## What is TelcoBridges FreeSBC today (Dec 2026)?

### Takeaway
TelcoBridges' FreeSBC is effectively retired. The vendor speaks of it in the past tense and replaced it with "ProSBC Lab": free, 3 concurrent sessions, not for production. The commercial product is ProSBC, with a 500-session minimum, about $5,000/year with support. It is a poor fit for a 13-agent customer.

### Cited Findings
- "FreeSBC was a free version of ProSBC." Existing licenses "remain active until their expiration date, but cannot be modified or renewed"; holders then move to ProSBC or ProSBC Lab — [TelcoBridges, FreeSBC/ProSBC Lab](https://telcobridges.com/sbc/products/freesbc-prosbclab/)
- The old freesbc.com/pricing address now redirects to that page — [freesbc.com/pricing](https://freesbc.com/pricing)
- ProSBC Lab: free, three concurrent sessions, "a non-commercial version"; production deployment "No", no HA, no transcoding, docs/forum support only — [same page](https://telcobridges.com/sbc/products/freesbc-prosbclab/)
- **Source conflict:** the docs still describe ordering a free FreeSBC license of up to 50 sessions with no support — [ProSBC docs](https://prosbcdocs.telcobridges.com/troubleshooting-and-support/support-links/customer-dashboard-user-guide/order-freesbc-license.md). The older wiki also still has a "FreeSBC and ProSBC" page (last edited 2025-12-08) with no retirement notice — [wiki](https://docs.telcobridges.com/wiki/FreeSBC). The product page is specific about non-renewal, so the docs look stale.
- ProSBC Essentials (self-hosted): $4.00/session/year at 500-1,999 sessions, minimum 500; support $3,000/year (waived at 2,500+ sessions). Vendor example: 500 sessions with support = $5,000/year. Active/standby HA included — [pricing](https://telcobridges.com/pricing/)
- Proof of Concept/Sandbox: $104/month billed annually, 500 sessions, aimed at small footprints or evaluation. Managed: from $600/month. Hosted + Managed: custom quote — [pricing](https://telcobridges.com/pricing/)
- Features: TLS/SRTP, STIR/SHAKEN, DDoS/SIP-flood protection, up to 60,000 sessions and 350,000 registrations per instance — [pricing](https://telcobridges.com/pricing/). It is a B2BUA — [wiki](https://docs.telcobridges.com/wiki/FreeSBC)
- Runs on VMware, KVM/Proxmox, AWS, Azure or bare metal — [ProSBC product page](https://telcobridges.com/sbc/products/prosbc/). The requirements matrix is organised by tested server, hypervisor and NIC, starting at 1,000 sessions — [requirements matrix](https://prosbcdocs.telcobridges.com/initial-installation/1.-instructions-by-platform/prosbc-requirements-matrix.md)
- Licensing: license files activate product functions — [uploading a license](https://prosbcdocs.telcobridges.com/initial-installation/3.-uploading-a-license.md); the vendor contrasts its paid subscription with open-source SBCs — [open-source SBC options](https://telcobridges.com/sbc/compare/open-source-sbc-options/)
- The vendor describes itself as "privately held and profitable" with 300+ ProSBC customers (vendor claim) — [telcobridges.com](https://telcobridges.com/)

### Inferences
- FreeSBC/ProSBC is proprietary, not open source: key-activated and sold by subscription, with no public source found. No page states "proprietary" outright.
- WebRTC should be assumed unsupported until the vendor confirms. The terms WebRTC, WebSocket and DTLS had zero hits in the docs' full-text export ([llms-full.txt](https://prosbcdocs.telcobridges.com/llms-full.txt)), and the home, pricing and product pages do not mention it. FreeSWITCH would then still need its own WSS/WebRTC exposure.
- Even the smallest production tier is bought for 500 sessions when the first customer needs a few dozen. It could make sense later, with several customers or a carrier that demands a supported SBC.

### Gaps
- Exact date FreeSBC sales/renewals ended: not stated on pages read.
- Exact minimum RAM/vCPU for a small ProSBC VM: not captured.
- Whether the $104/month Sandbox may carry live customer traffic: the page wording is ambiguous; ask the vendor.
- Independent ProSBC user reviews were not read in full; search surfaced a Gartner listing only as a snippet.

## Are the two related?

### Takeaway
No relation found beyond the name.

### Cited Findings
- A case-insensitive search of the repo's files and commit messages for "telcobridges" and "prosbc" returned nothing — [repo](https://github.com/rasonyang/freesbc)
- Different origin and model: one is an individual's Apache-2.0 Go project first committed in July 2026 — [repo](https://github.com/rasonyang/freesbc); the other is a free tier of a commercial product from a Canadian company — [TelcoBridges](https://telcobridges.com/sbc/products/freesbc-prosbclab/)

### Inferences
- They are unrelated and share no code. The name overlap creates two practical risks: documentation and search results get mixed up, and the open-source project could be pushed to rename if TelcoBridges asserts rights in the name.

### Gaps
- Trademark status of "FreeSBC" was not checked. Neither side publishes a statement about the other that we found.

## What does an SBC do, and is one needed here?

### Takeaway
With a Telnyx or Twilio WebRTC SDK, the provider runs the public voice edge and you need no SBC of your own. With self-hosted FreeSWITCH you need the SBC *functions* (access control, flood/fraud protection, NAT, encryption), but for about 13 agents a carefully locked-down FreeSWITCH can supply many of them; a separate SBC is hardening and becomes more valuable as customers are added.

### Cited Findings
- RFC 5853 lists SBC functions: topology hiding, media traffic management, fixing capability mismatches, maintaining NAT bindings, access control, protocol repair, media encryption. It also warns that an SBC is a single point of failure — [RFC 5853](https://www.rfc-editor.org/rfc/rfc5853.txt)
- **Telnyx SDK path:** rtc.telnyx.com is "the translation layer" between WebRTC on the SDK side and SIP on Telnyx's platform side. Your side is a backend using Call Control/TeXML and webhooks; the SDK alone cannot orchestrate call flow — [Telnyx architecture](https://developers.telnyx.com/docs/development/webrtc/architecture.md)
- **Twilio SDK path:** your side is HTTP endpoints: an access-token endpoint, TwiML voice URL, fallback and status callbacks — [Twilio Voice SDKs](https://www.twilio.com/docs/voice/sdks)
- **Own FreeSWITCH path:** FreeSWITCH natively supports SIP over WSS, automatic DTLS-SRTP and ICE. It generates no TURN relay candidates; TURN is configured in the browser — [SignalWire docs](https://developer.signalwire.com/freeswitch/users-and-endpoints/webrtc-sip/)
- TelcoBridges (an SBC vendor, so interested) says FreeSWITCH is the closest single open-source match for the SBC role, but the operator must build flood protection, rate limiting, STIR/SHAKEN integration and monitoring. It recommends open source mainly for teams with strong in-house SIP engineering — [open-source SBC options](https://telcobridges.com/sbc/compare/open-source-sbc-options/)
- Putting Kamailio at the public edge with FreeSWITCH on a private network is an established pattern discussed by users — [Kamailio mailing list](https://lists.kamailio.org/pipermail/sr-users/2021-March/112135.html)

### Inferences
- Neither Telnyx nor Twilio docs literally say "no SBC needed"; this follows from the customer never exposing SIP or RTP.
- **Fit by option for this scenario** (one developer, about 13 agents, 21-22k min/month, peak about 940 calls/day):

| Option | SBC needed? | Judgement |
|---|---|---|
| CPaaS WebRTC SDK | No | Best MVP fit: least voice infrastructure for one developer |
| FreeSWITCH + SIP trunk, agents on WebRTC | Functions yes, separate box optional at first | Feasible, but the developer owns security, NAT/TURN, upgrades and on-call |
| FreeSWITCH + rasonyang/freesbc | It is the SBC | Pilot/lab now; reconsider after 1.0 and evidence of outside production use |
| FreeSWITCH + TelcoBridges ProSBC | It is the SBC | Oversized; WebRTC unconfirmed; about $5,000/year |
| FreeSWITCH + ProSBC Lab | n/a | Excluded: production use not allowed, 3 sessions |
| FreeSWITCH + Kamailio/rtpengine | It is the SBC role | More proven pattern, steeper learning curve |

- An SBC does not replace toll-fraud controls (spend caps, destination allowlists, per-user limits), US compliance work (E911, STIR/SHAKEN attestation, outbound-calling rules), call recording, or the app itself. freesbc explicitly leaves fraud rules, limits and CDRs to the switch.
- Minimum baseline if FreeSWITCH is run without an SBC: allow trunk SIP only from carrier IP ranges, expose only WSS plus the RTP range, no public SIP/UDP registration, strong per-device credentials, fail2ban-style blocking, outbound US-only allowlist and provider-side spend caps. This is engineering judgement, not a cited standard.

### Gaps
- No quantified data was found on incident rates for small FreeSWITCH deployments with and without an SBC.
- CPaaS vs trunk cost comparison is out of scope for this note.
