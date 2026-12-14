# CPaaS + WebRTC SDK vs self-hosted FreeSWITCH vs hybrid (US, as of 2026-12-14)

Bottom line: start on A (Telnyx WebRTC, server-side call control, thin provider adapter). At 22,000 min/month, B saves at most about $132/month of Telnyx platform fees, which is less than a modest two-node setup costs before any labour. B pays back at roughly 157,000 min/month with light ops, or 240,000 with build cost included. These thresholds depend on my labour assumptions.

Labels: "Cited" = page read or search extract as marked. "Inference" = my reasoning or arithmetic. [S] = seen only in a search extract, not opened.

## 1. What are current US prices?

### Takeaway
Telnyx is the cheapest of the three for voice here. Both Telnyx and Twilio round each call up to a full minute, so moving to their SIP trunks does not recover the rounding loss.

### Cited Findings
| USD list price | Telnyx | Twilio | SignalWire |
|---|---|---|---|
| SIP trunk, local out / in, per min | from 0.005 / from 0.0032 | 0.0100 (48 states) / 0.0045 | not shown separately |
| Programmable voice, local out / in | 0.002 + trunk = 0.007 / 0.0052 | 0.0140 / 0.0085 | 0.0080 / 0.0066 |
| WebRTC/client leg, per min | 0.002 | 0.0040 | 0.0030 |
| Recording, per min | 0.002 | 0.0025 | 0.0020 |
| Recording storage, per min-month | 0 | 0.0005 | not found |
| Toll-free inbound | trunk from 0.015 | 0.0220 (trunk 0.0180) | 0.0147 |
| Toll-free outbound | trunk free | 0.0140 (trunk 0.0011) | 0.0069 |
| Local / toll-free number, per month | 1.00 / 1.00, +0.10 for SMS/MMS | 1.15 / 2.15 | 0.50 / 0.80 |
| E911, per number-month | 1.50 | 0.75 | 0.75 |
| CNAM | 0.003/query or 0.40/number-month inbound [S] | not on pages read | 0.008/lookup |
| AMD, per call | 0.002 standard, 0.0065 premium | 0.0075 | 0.006 |

- Telnyx sources — [SIP trunk](https://telnyx.com/pricing/elastic-sip), [Voice API](https://telnyx.com/pricing/call-control), [numbers](https://telnyx.com/pricing/numbers), [lookup/CNAM](https://telnyx.com/pricing/number-lookup)
- Twilio sources — [Voice](https://www.twilio.com/en-us/voice/pricing/us), [Elastic SIP](https://www.twilio.com/en-us/sip-trunking/pricing/us)
- SignalWire source — [Voice](https://signalwire.com/pricing/voice)
- Telnyx bills WebRTC in addition to the PSTN leg. Its example is outbound $0.005 + $0.002 = $0.007/min, with two CDRs. This is a 2021 release note, but the $0.002 rate matches today's price page — [Telnyx](https://telnyx.com/release-notes/webrtc-billing-and-reporting)
- Telnyx uses 60/60 billing: an 11-second call is billed as 60 seconds. It no longer offers 6-second increments — [Telnyx](https://support.telnyx.com/en/articles/1130659-billing-increments)
- Twilio rounds partial minutes up, per call leg, including Voice SDK and Elastic SIP [S; direct fetch returned 403] — [Twilio](https://support.twilio.com/hc/en-us/articles/223132307-How-do-you-round-minutes-for-billing)
- Channels: Telnyx lists no charge for concurrency. Optional inbound channels cost $12/month each for the first 10 — [Telnyx](https://telnyx.com/pricing/elastic-sip). Twilio includes unlimited concurrency — [Twilio](https://www.twilio.com/en-us/sip-trunking/pricing/us)
- Telnyx calls-per-second surcharge: first 5 CPS free, then $12 per CPS. The article says it extends to Voice API from 2026-12-01 — [Telnyx](https://support.telnyx.com/en/articles/7834487-calls-per-second-cps-surcharge)
- Twilio high-cost destinations cost more ($0.0620/min for Zone 4 trunking) — [Twilio](https://www.twilio.com/en-us/sip-trunking/pricing/us)
- Twilio charges $75 per 911 call from a number with no registered emergency address — [Twilio](https://www.twilio.com/en-us/sip-trunking/pricing/us)
- 10DLC messages, base rate:
  - Telnyx SMS $0.004 each way; MMS $0.015 out, $0.005 in — [Telnyx](https://telnyx.com/pricing/messaging)
  - Twilio SMS $0.0083 each way; MMS $0.022 out, $0.0165 in — [Twilio](https://www.twilio.com/en-us/sms/pricing/us)
- Carrier fees for outbound SMS are extra: AT&T $0.0035, T-Mobile $0.0045, Verizon $0.005 — [Telnyx](https://telnyx.com/pricing/messaging), [Twilio](https://www.twilio.com/en-us/sms/pricing/us)
- Twilio 10DLC registration [S]: brand $4.50, standard vetting $41.50, campaign review $15, campaign $1.50-10/month — [fees](https://support.twilio.com/hc/en-us/articles/1260803965530), [campaign FAQ](https://support.twilio.com/hc/en-us/articles/11587910480155-A2P-10DLC-Campaign-Vetting-FAQ)
- STIR/SHAKEN: no separate per-call fee appeared on any pricing page read. That is not proof that none exists.

### Inferences
- The existing plan's $0.007/min for Telnyx covers either WebRTC + trunk, or Voice API + trunk. A browser call that also uses Voice API features may stack both: $0.009 out, $0.0072 in. I budget the stacked rate.

### Gaps
- Whether Telnyx charges the Voice API fee on both legs of a bridged call. Confirm with a test call and its CDRs.
- Taxes, USF pass-through and high-cost-area charges on provider invoices.
- Telnyx's own 10DLC fees, and SignalWire's billing increment.
- A US trunk with published 6-second billing was not researched. Bandwidth prices were not checked.

## 2. What does each option cost at this volume, and when does B pay back?

### Takeaway
A on Telnyx is about $466/month in telecom charges, against the $1,326 baseline. B on Telnyx trunks is about $376 on one server or $526 with two nodes, before labour.

### Cited Findings
- DigitalOcean: 2 vCPU/4 GiB basic $24; CPU-optimized 2 vCPU $42, 4 vCPU/8 GiB $84. Each includes at least 4,000 GiB transfer — [DigitalOcean](https://www.digitalocean.com/pricing/droplets)
- Telnyx's own example uses the same formula: 100,000 min at 60% outbound = $628, without WebRTC or recording — [Telnyx](https://telnyx.com/pricing/call-control)

### Inferences
**Assumptions**
- Minutes split like calls: 81% outbound = 17,820 min, 19% inbound = 4,180 min. All are billed at local rates.
- Every minute is recorded and uses one WebRTC leg.
- 134 numbers. 13 E911 registrations, one per agent.
- 5,500 one-segment SMS with a blended $0.0045 carrier fee. One $10/month campaign.
- 2,755 inbound CNAM lookups (19% of 14,500 calls).

**Option A, monthly**

| Line | Telnyx | Twilio | SignalWire |
|---|---|---|---|
| PSTN minutes | 17,820×0.005 + 4,180×0.0032 = 102.48 | 17,820×0.014 + 4,180×0.0085 = 285.01 | 17,820×0.008 + 4,180×0.0066 = 170.15 |
| Voice API fee | 22,000×0.002 = 44.00 | in rate | in rate |
| WebRTC leg | 22,000×0.002 = 44.00 | 22,000×0.004 = 88.00 | 22,000×0.003 = 66.00 |
| Recording | 44.00 | 55.00 | 44.00 |
| Numbers | 134.00 + 13.40 SMS add-on | 149.50 + 8.60 = 158.10 | 65.00 + 3.20 = 68.20 |
| E911 ×13 | 19.50 | 9.75 | 9.75 |
| SMS + carrier fees | 5,500×0.0085 = 46.75 | 5,500×0.0128 = 70.40 | 5,500×0.00865 = 47.58 |
| 10DLC campaign (Twilio's upper figure for all) | 10.00 | 10.00 | 10.00 |
| CNAM lookups | 8.27 | not priced | 22.04 |
| **Total** | **about $466** | **about $676** | **about $438** |

- SignalWire's $0.00415 SMS rate comes from the existing plan. I did not re-check it.
- Twilio storage adds about $11 per retained month of recordings, so $132/month once 12 months are held.

**Option B on Telnyx trunks, monthly**

| Line | Single node | Two nodes |
|---|---|---|
| Trunk minutes | 102.48 | 102.48 |
| Numbers, SMS, E911, CNAM, campaign (same as A) | 231.92 | 231.92 |
| Servers | 42.00 | 2×84 + 24 for TURN/monitoring = 192.00 |
| **Total before labour** | **about $376** | **about $526** |
| Against A on Telnyx | saves about $90 | costs about $60 more |

- On Twilio trunks, B's minutes would cost $197.01 instead of $102.48.
- Excluded from both: web app hosting, database, transcription, recording storage in your own bucket, taxes, legal, and regulatory filings.

**Labour, stated separately (my assumptions, $75/hour)**

| | A | B |
|---|---|---|
| Extra media-layer build | 0 | 160 h = $12,000, or $500/month over 24 months |
| Extra ops per month | 0 (reference) | 10 h = $750 |

**Break-even**
- B removes $0.006/min on Telnyx (Voice API 0.002 + WebRTC 0.002 + recording 0.002). Formula: extra fixed cost ÷ 0.006.

| Extra fixed cost per month | Minutes/month vs Telnyx A | vs Twilio A (saves 0.0148/min) |
|---|---|---|
| Single node, $42 | 7,000 | 2,800 |
| Two nodes, $192 | 32,000 | 13,000 |
| Two nodes + 10 h ops, $942 | 157,000 | 64,000 |
| Same + build amortised, $1,442 | 240,000 | 97,000 |

- 157,000 minutes is about seven customers of this size. At larger volumes more servers are needed, so the true threshold is somewhat higher.
- The Twilio column moves two things at once: self-hosting and a switch to Telnyx trunks. Choosing Telnyx for A captures much of that saving with no servers.
- If the app never needs the Voice API fee, B removes only $0.004/min and every Telnyx threshold rises by half.
- A trunk with 6-second billing would save at most about 7,400 rounded-off minutes × $0.00466 = $34/month here.

**Sensitivities**
- E911 on all 134 Telnyx numbers instead of 13: +$181.50, total about $648. This outweighs the entire self-hosting saving.
- Each 1,000 inbound minutes on toll-free rather than local: +$11.80 on Telnyx.
- Baseline gap: 1,326 − 466 = about $860/month. If the $200 commitment is real and separate, about $1,060. This is not net saving, because it leaves out the app, support, taxes and compliance costs that the baseline vendor absorbs.

### Gaps
- Actual inbound/outbound minute split, toll-free minutes, SMS segments and MMS share.
- Whether the $1,326 includes taxes and fees.
- Labour hours are estimates, not sourced.

## 3. Does A need an SBC? When does B?

### Takeaway
A needs no SBC. A single-tenant FreeSWITCH can also run without a separate one, but it needs strict firewalling, TLS and TURN. A proxy or SBC becomes worthwhile with several nodes, several carriers or customer-owned SIP equipment.

### Cited Findings
- FreeSWITCH accepts WebRTC directly through a `wss-binding` on its Sofia profile. It needs a CA-signed certificate and a correct public `ext-rtp-ip` — [SignalWire docs](https://developer.signalwire.com/freeswitch/FreeSWITCH-Explained/Configuration/WebRTC_3375381)
- FreeSWITCH has no TURN configuration. The browser obtains relay addresses from TURN — [SignalWire docs](https://developer.signalwire.com/freeswitch/FreeSWITCH-Explained/Configuration/WebRTC_3375381)

### Inferences
- In A, the browser connects to the provider's edge, and the provider owns the carrier interconnect. Your backend handles only HTTPS webhooks and commands, so there is no SIP border of yours to protect.
- In B, add Kamailio/OpenSIPS + rtpengine, or an SBC, when any of these apply: two or more FreeSWITCH nodes behind one address, draining nodes without dropping calls, two or more carriers with different SIP behaviour, customer PBXs or desk phones, or SIP exposed to the open internet at scale.
- Until then: allow SIP only from carrier IP ranges, keep the event socket private, rate-limit, cap spend and destinations to limit toll fraud.

### Gaps
- The FreeSWITCH docs read do not discuss when an SBC is needed. The triggers above are engineering judgement.

## 4. Which regulations affect the architecture?

### Takeaway
A keeps signing, 911 routing and carrier relations with the provider, but reselling under your own brand probably still makes you a regulated provider. Running your own switch, or mixing carriers' numbers, may add a duty to hold your own signing certificate.

### Cited Findings
**Status, USF and Form 499**
- Interconnected VoIP means real-time two-way voice over broadband, with IP-compatible equipment, that can receive calls from and place calls to the public network. For 911 purposes, outbound-only service also counts — [47 CFR 9.3](https://www.law.cornell.edu/cfr/text/47/9.3)
- VoIP providers have no exemption from registering and filing Form 499-A. De minimis filers skip direct USF contributions but still file it — [USAC](https://www.usac.org/service-providers/contributing-to-the-usf/who-must-contribute/)
- The USF factor is 42.0% for Q4 2026 and a proposed 48.3% for Q1 2027 [S] — [USAC](https://www.usac.org/service-providers/making-payments/contribution-factors/), [Broadband Breakfast](https://broadbandbreakfast.com/usf-contribution-factor-to-hit-record-48-3-in-first-quarter-of-2027/)
- The VoIP safe harbor treats 64.9% of telecom revenue as interstate [S] — [USAC training](https://www.usac.org/wp-content/uploads/service-providers/documents/training/2026/July-2026-Revenue-Reporting-for-VoIP-Resellers.pdf)

**STIR/SHAKEN**
- Third-party signing is still allowed, but a provider with the implementation duty must make all attestation decisions and have calls signed with its own certificate — [Federal Register, 2025-08-19](https://www.govinfo.gov/content/pkg/FR-2025-08-19/html/2025-15809.htm)
- Providers without control over the necessary network infrastructure, such as pure resellers, do not have that duty. Their wholesale provider authenticates the calls — [same](https://www.govinfo.gov/content/pkg/FR-2025-08-19/html/2025-15809.htm)
- Telnyx requires your own SPC token if you use it alongside another provider and send other operators' numbers over Telnyx, or Telnyx numbers over another provider. Customers using only Telnyx numbers, or a limited set of outside verified numbers, do not need one — [Telnyx](https://support.telnyx.com/en/articles/10806916-understanding-the-fcc-s-eighth-report-and-order-on-third-party-authentication)
- Getting a token involves an OCN, Form 499-A, RMD, STI-PA registration and a certificate authority. Telnyx offers hosted signing with your certificate — [Telnyx](https://support.telnyx.com/en/articles/10806916-understanding-the-fcc-s-eighth-report-and-order-on-third-party-authentication)

**Robocall Mitigation Database (RMD)**
- Voice providers must run a mitigation program, answer tracebacks within 24 hours, update filings within 10 business days and recertify by March 1 each year. Other providers may not accept traffic directly from an unlisted domestic provider — [47 CFR 64.6305](https://www.law.cornell.edu/cfr/text/47/64.6305)
- The FCC describes the existing filing duty as covering non-facilities-based providers, including VoIP resellers — [FCC 26-49](https://docs.fcc.gov/public/attachments/FCC-26-49A1.txt)
- FCC 26-49 (July 2026) is a proposal, not a rule. It would extend "voice service" to cloud providers, dialing platforms and call centers. I read only the first part of it — [FCC 26-49](https://docs.fcc.gov/public/attachments/FCC-26-49A1.txt)

**911 and Kari's Law**
- Interconnected VoIP must provide E911, collect a Registered Location before first use where automatic location is not feasible, let users update it, disclose limitations and keep each subscriber's acknowledgment — [47 CFR 9.11](https://www.law.cornell.edu/cfr/text/47/9.11)
- Multi-line systems must allow direct 911 dialing with no prefix, notify a central contact, and convey dispatchable location. Duties fall on sellers, installers and operators — [47 CFR 9.16](https://www.law.cornell.edu/cfr/text/47/9.16)

**Outbound calling**
- Telemarketing calls: no more than 3% of live-answered calls abandoned, per campaign over 30 days. A call is abandoned if no agent connects within 2 seconds of the greeting. Let it ring at least 15 seconds or four rings — [47 CFR 64.1200(a)(6)-(7)](https://www.law.cornell.edu/cfr/text/47/64.1200), [FTC 16 CFR 310.4](https://www.law.cornell.edu/cfr/text/16/310.4)
- Telephone solicitations only 8 a.m.-9 p.m. local time of the called party, with Do-Not-Call checks. Consent revocation is honoured within 10 business days — [47 CFR 64.1200](https://www.law.cornell.edu/cfr/text/47/64.1200)
- An autodialer is equipment using a random or sequential number generator — [47 CFR 64.1200(f)](https://www.law.cornell.edu/cfr/text/47/64.1200)

**Short calls, carrier limits and reputation**
- Telnyx counts connected outbound calls of 6 seconds or less. If they exceed 15% of connected calls at month end, charges apply to all short calls that month. No domestic amount is published on the page — [Telnyx](https://support.telnyx.com/en/articles/1130707-what-are-short-duration-calls)
- Twilio prohibits a high monthly volume of unanswered attempts from one number, and low average outbound duration. It gives no numeric limits — [Twilio](https://www.twilio.com/en-us/legal/service-country-specific-terms/voice-sip)
- Telnyx cites under 100 calls per number per day as common advice, and says carriers publish no exact limits [S] — [Telnyx](https://telnyx.com/resources/phone-number-reputation)
- Telnyx reputation tools: monitoring $100/month, checks $0.10 per number, remediation $1 per number — [Telnyx](https://telnyx.com/pricing/numbers)
- Telemarketers must transmit a caller ID number. Substituting the seller's service number is allowed if it is answered in business hours — [16 CFR 310.4(a)(8)](https://www.law.cornell.edu/cfr/text/16/310.4)

**Recording consent**
- California applied its all-party recording statute to calls recorded in one-party Georgia, and said advising all parties at the outset avoids the violation [S] — [Kearney v. Salomon Smith Barney](https://scocal.stanford.edu/opinion/kearney-v-salomon-smith-barney-33656)
- California's cellular-call statute applies to call participants as well as eavesdroppers [S] — [Seyfarth on the 2021 ruling](https://seyfarth.com/news-insights/california-supreme-courts-holds-that-recording-cell-phone-calls-without-consent-is-unlawful-and-subjects-recorders-to-class-action-exposure.html)

### Inferences
- Volume is modest: 11,745 outbound calls ÷ 21 days ÷ 130 numbers = about 4.3 per number per day, if spread evenly. Average rate is about 0.024 CPS over 8-hour days, far below the 5 CPS free tier.
- Average talk time is about 1 minute per call, so short calls are the number to check. Use the customer's call log: connected outbound calls of 6 seconds or less ÷ all connected outbound calls.
- One agent clicking one call avoids most abandoned-call risk, since an agent is already on the line. Parallel or predictive dialing creates it, so leave that out of the MVP.
- Local-area numbers look defensible when they are assigned to the customer, answer callbacks and are not rotated to evade labels. Have counsel confirm.
- A recording announcement must play on outbound calls too, which are 81% here. The call flow needs per-call announcement, consent logging and a no-record mode.
- If USF contributions were owed directly, 64.9% × 48.3% = about 31% of assessable telecom revenue. Pricing should allow for it.

**Needs a telecom lawyer**
1. Provider status, and whether a first customer that is an affiliate changes it.
2. RMD category, and whether running FreeSWITCH counts as "control" that triggers your own token.
3. Form 499, USF, state registration, 911 fees and taxes.
4. E911 and Kari's Law split between you, the customer and the provider.
5. Recording and AI-transcription consent wording by state.
6. Dialer design, state telemarketing laws, local-presence policy.
7. CPNI duties and customer contract terms.

### Gaps
- eCFR and FederalRegister.gov blocked automated access, so rule text was read at Cornell LII and GovInfo. Confirm against eCFR before relying on it.
- Whether the $100 RMD fee is now in effect. An early-2026 source said not yet [S] — [Nelson Mullins](https://www.nelsonmullins.com/insights/alerts/fcc-download/all/robocall-mitigation-database-rmd-annual-recertification-march-1-2026)
- The USF de minimis dollar threshold, state telemarketing laws, and CPNI rules were not verified.

## 5. Can the provider stay swappable so FreeSWITCH can be added later?

### Takeaway
Yes, if call logic and records live in your backend and provider code sits behind two adapters. Regulation makes live failover across carriers harder than the code does.

### Cited Findings
- Telnyx sells WebRTC, Voice API and SIP trunking as separately billed items — [Telnyx](https://telnyx.com/pricing/call-control)
- Twilio offers bring-your-own-carrier trunking at $0.0040/min — [Twilio](https://www.twilio.com/en-us/voice/pricing/us)
- FreeSWITCH accepts SIP-over-WebSocket browser clients — [SignalWire docs](https://developer.signalwire.com/freeswitch/FreeSWITCH-Explained/Configuration/WebRTC_3375381)
- Sending one provider's numbers through another can require your own SPC token under Telnyx's policy — [Telnyx](https://support.telnyx.com/en/articles/10806916-understanding-the-fcc-s-eighth-report-and-order-on-third-party-authentication)

### Inferences
- **Server adapter:** dial, answer, bridge, transfer, hold, play, record, hang up, plus normalised events. Keep your own call ID and state machine, idempotent event handling, and raw provider payloads for audit.
- **Browser adapter:** register, call, answer, mute, hold, DTMF, device selection, quality stats. Telnyx's SDK would be replaced by a SIP.js-type client for FreeSWITCH.
- **Own the data:** recordings copied to your storage, call records, number inventory, E911 addresses, consent logs, 10DLC records.
- **Avoid lock-in:** do not put routing in a provider's visual flow builder or use provider-only AI features in the core path.
- **Hybrid path (C):** keep numbers, 911, SMS and signing at Telnyx. Connect FreeSWITCH to Telnyx by SIP trunk and move selected customers or features to it. Using the same carrier should avoid a port and the mixed-number problem.
- Do not build a FreeSWITCH adapter now. A fake provider for tests will show whether the interface holds. Switching still means re-testing audio, transfers, recording and 911.

**Reasons to start C before the cost threshold:** custom real-time audio, supervisor whisper/barge the provider cannot do, customer PBX connections, data-residency demands, or provider quality problems.

**Risk comparison (judgement)**

| Risk | A | B | C |
|---|---|---|---|
| One-developer operational load | Low | High | Medium to high |
| Outage ownership | Provider | You + carrier | Both |
| Toll fraud and SIP attacks | API keys, spend limits | Full SIP exposure | Both |
| Vendor price or account action | Highest | Lower, trunk still a dependency | Medium |
| STIR/SHAKEN burden | Lowest if a pure reseller | Unclear, may need own token | Unclear |
| Media control | Limited | Full | Full where needed |

**Where the existing plan should change**
- Its core choice (CPaaS first, own core later) holds up.
- It says signing with another party's token is barred since 2025-09-18. That applies to providers with the implementation duty, not to pure resellers.
- "Own core pays back at large volume" is right, but the saving is the $0.004-0.006/min platform fee, not the carrier minute, which B still buys.
- It budgets E911 on every number. Check whether per-user registration is acceptable: the difference is $181.50/month here.
- It defers all dialing features. With 81% outbound calls, click-to-call, Do-Not-Call checks, local caller ID choice and short-call monitoring belong in this customer's first release. Automated dialing can still wait.
- Provider abstraction alone does not give multi-carrier failover, because of the signing and number-ownership rules.

### Gaps
- Telnyx's process for moving a number from a Voice API app to a SIP trunk was not tested.
- Whether Telnyx accepts 13 E911 registrations for agents who show any of 130 numbers. Ask before launch.
