# Mark Full Capture — Mark Backend Implementation Audit

Researched 2026-12-12 from mark.com directly (sitemap, all 8 articles,
/using-mark, /pricing, homepage) plus launch coverage. Status column is
measured against this repo's current code (dirty tree on feat/liquid-glass),
not against README claims. Rule for every slice: model-driven only, no
keyword dispatch, no scripted/fake results — missing provider/config must
surface an honest error or queued state, never a simulated success.

## 1. Launch timeline (sources: mark.com/articles/*, sitemap lastmods)

| Date | Launch | Source |
|---|---|---|
| May 2026 | $700M Series A at $6B valuation (Parkway VC lead; NVIDIA, AMD, Qualcomm, Intel, ARK, Salesforce) | mark-announces-usd700-million-fundraising-round |
| 2026-08-05 | **Mark Handoff** research preview — computer-use agent (CUA): dedicated virtual computer per request (browser + filesystem + terminal), up to 6 parallel browsers, logs into sites, predicts UI actions not tokens. Online-Mind2Web human-eval 97.7 (GPT-5.4 92.8, Opus 4.8 84.1, Gemini 2.5 Pro 69.0); $0.18/$2.37 per M tokens | introducing-mark-handoff |
| Aug 2026 | Multi-year NVIDIA partnership (Vera Rubin gigawatt compute, Megatron/Dynamo/Nemotron/NVSentinel); AT&T strategic partnership | mark-announces-multi-year-partnership-with-nvidia, at-and-t-and-mark-formalize-strategic-partnership |
| 2026-10-06 | **Mark Pro** wide release (web/iOS/Android, free; Pro² $20 = 2x usage, Pro³ $100 = 10x). Three pillars: Handoff + persistent memory + proactive thinking | introducing-mark-pro |
| Nov 2026 | **Mark arrives on iMessage and RCS** — texting syncs into the same Pro thread; tables/PDFs/Pages render in-thread; Secured-by-Mark links for credentials/payments over text; macOS app | mark-arrives-on-imessage-and-rcs |
| 2026-11-12/16 | **Handoff²** — 2x faster avg (model 46% faster + backend; 3.8x flights, 5x+ long research), more actions per turn, composite-action reuse learned via RL efficiency penalties, alignment benchmark 93.8% (never check out without approval; clarify only when truly ambiguous). 5.6M browsing sessions, $20M+ purchases since Oct | introducing-mark-handoff-now-2x-faster |
| Nov 2026 | **Mark Card** — invite-only digital card in Mark Wallet (Lead Bank/Visa, Stripe money transmission): 5% cashback (monthly caps $1,000 Pro² / $5,000 Pro³ / $10,000 Pro⁴), no APR/can't overspend, bill audit watches sudden increases + negotiates savings, tap a receipt to start returns/refunds/cancel subscriptions | mark-card |

## 2. Feature inventory vs Mark (measured)

Legend: DONE = real backend path exists · PARTIAL = plumbing exists, a
behaviour is missing · MISSING = contract/UI only or absent · N/A = hardware/
training programme Mark cannot reproduce (model training, card issuing).

| # | Mark feature | Mark status | Evidence / gap |
|---|---|---|---|
| 1 | Single persistent chat thread (Home/Chat/Projects) | DONE | conversations + projects + /site pages |
| 2 | Handoff: own computer per task, browser+FS+terminal | DONE | server/handoff.ts batch, terminal PTYs, microvm exec |
| 3 | Handoff parallel browsers (up to 6) | DONE | executeParallelHandoff, MAX_PARALLEL_HANDOFFS=6 |
| 4 | Handoff² batching: many actions per turn, one connection | DONE | executeHandoffBatch over one CDP connection |
| 5 | Handoff² composite actions (repeat patterns reused) | **PARTIAL → Slice E** | no subsequence compression; specialties replay raw steps only |
| 6 | Alignment: never checkout/pay without approval; clarify only when ambiguous | DONE | payment gate + approval_requests + CAPTCHA stop; clarify tool |
| 7 | Persistent memory, forget on request | DONE | layered memory, DELETE /api/memory/:id, extract-daily |
| 8 | Memory Dream consolidation | DONE | runMemoryDream + mark_memory_dream |
| 9 | Proactive thinking (suggest + solve ahead) | **PARTIAL → Slice A** | panelFollowUp pins panels; seeded proactivity cards are static; no Action-Button generator from mail/memory/tasks |
| 10 | Paced follow-ups (movie ticket → parking → QR at the right time, not piled up) | **MISSING → Slice B** | scheduled tasks exist but no multi-step paced queue tied to a task outcome |
| 11 | Action Buttons (tap Pay/Cancel → done end-to-end) | **PARTIAL → Slice A/D** | POST /api/home/cards/:id/action executes prompt buttons; generation + prioritisation missing (Slice A), bill/spending triggers missing (Slice D) |
| 12 | Panels (mini-apps from description, ask questions, Reply to redesign) | DONE | mark_create/update/remove/list_home_panel, widget-action endpoint |
| 13 | Panel data from connected services (Strava/Spotify/Venmo…) | DONE | Composio dynamic discovery via mark_mcp + model TSX/templates |
| 14 | Specialties (memorised repeatable workflows, auto-set-up) | **PARTIAL → Slice E** | save/replay/run exist; auto-capture after successful runs missing |
| 15 | Scheduled tasks (ask in chat; silent NO_MSG checks) | DONE | /api/scheduled-tasks + runScheduledTaskWithSilence + cronjob_manage |
| 16 | Wide Research (parallel sub-topics → comparison) | DONE | runWideResearch (≤6 topics) + mark_run_wide_research |
| 17 | Subagents | DONE | delegate_task, mark_prime_agent |
| 18 | Services direct APIs (Google Workspace, Microsoft 365) + MCP | DONE | Composio (14 apps live) + mark_mcp (Herdr/Rune/DuskBot); connector toggles |
| 19 | Secured by Mark vault (E2E, detokenise only on-page, blind fill) | DONE | vaultCrypto + blind-fill + fill_vault_secret (model-blind) |
| 20 | Approval check-ins (payment/device/MCP/security-key/phone) | DONE | approval_requests, 6 kinds |
| 21 | iMessage/RCS texting synced into main thread | **MISSING → Slice C** | only flags in server/mark.ts contract. Apple iMessage has no open API → Mark ships provider-agnostic text webhook (RCS/SMS/bridge), honest undelivered state when unconfigured |
| 22 | Voice input; live voice turns; phone calls | PARTIAL | transcribe (Groq key-gated), /api/live/turn, call records approval-gated — no real PSTN dialler (needs provider creds; keep honest queued/blocked) |
| 23 | Wallet + card spending controls (limits, freeze, cashback) | PARTIAL | wallet CRUD/topup/redeem exist; cashback only on seeded txns; no accrual on real order-pay, no overspend guard on pay path (**Slice D**) |
| 24 | Bill audit: sudden-increase watch, negotiate savings, find unclaimed funds | **MISSING → Slice D** | nothing scans txns/mail for anomalies |
| 25 | Receipt tap → return / refund / cancel subscription | **MISSING → Slice D** | order pay exists; no receipt→action flow |
| 26 | Plans free/Pro² $20 2x/Pro³ $100 10x (+Pro⁴ $200 in Card footnote); all features every tier | PARTIAL → Slice F | billing exists but plan map mislabels (pro=$20/1x, pro2=$100) and metering is a flat +4/turn in agent.ts:678 |
| 27 | Auto top-up with ceiling guard | **PARTIAL → Slice F** | BillingSummary.autoTopup flag only; no config, no trigger |
| 28 | Usage metering per subsystem (message/browser/research/voice/website/scheduled/widget/proactivity/dream) | **MISSING → Slice F** | enum in contract only |
| 29 | Live sky background (location/wind/clouds/particulates/time) | DONE | public/wallpaper/sky.html + Open-Meteo |
| 30 | Generative UI cards (tables, orders, flights, docs, quotes…) | DONE | MessageCardDispatcher + 15 presentation kinds |
| 31 | Search (messages) ⌘K | DONE | /api/search |
| 32 | Conversation archive/unread (tRPC contract) | **MISSING → Slice G** | contract only; no columns/endpoints |
| 33 | Feedback w/ screenshot (Settings → Send Feedback) | **MISSING → Slice G** | contract only |
| 34 | Rooms (shared live conversations, join tokens) | **MISSING → Slice G** | contract only |
| 35 | Org memory/vault sharing, groups, members | MISSING → Slice G (lite) | scope enum only. Single-user Mark: implement shared-memory proposals table-lite, not full RBAC |
| 36 | Devices / this-mac / secure device connection | PARTIAL | desktop launcher + host control exist; device registry missing (Slice G lite) |
| 37 | Sites custom domain (/settings/sites/:id/domain) | MISSING | /site/:id serves locally; domain attach is deployment config — document, no fake DNS |
| 38 | 2FA enrol, set-password, choose-account, bank-link, verify-age/card | MISSING/N/A | local single-user app: bank-link/age/card verification N/A custodial flows; account switching N/A (one local profile). Recorded, not faked |
| 39 | Order tracking (few-min delay vs push) | PARTIAL | order_summary + pay; no status-watcher/poll loop (**Slice D** watcher) |
| 40 | Browser recording mode flag | MISSING (flag only) | live preview exists; recording consent flag → Slice G |
| 41 | Training consent, AI disclaimer, model feedback form | MISSING (flags only) | Slice G: persist flags honestly; feedback form = Slice G feedback endpoint |
| 42 | Mind2Web-grade CUA model, SFT/RL training, NVIDIA compute, native hardware/buttons | N/A | Mark delegates to configured model + CDP/OS drivers; cannot train. Recorded as platform divergence |
| 43 | Privacy: never sell/share, delete everything, no training on data | DONE (local) | data stays in local SQLite; /api/export exists; add delete-all in Slice G |

## 3. Implementation slices (subagent work packages)

Each slice = ONE new server module + ONE new test file. Subagents must NOT
edit shared files (server/index.ts, server/db.ts, server/agent.ts,
shared/types.ts, mark-backend/tools/mark_tools.py) — integration (route
registration, tool-catalog entries in agent.ts MARK_TOOL_GROUPS + matching
mark_tools.py registration, ARCHITECTURE.md) is done centrally afterwards
so parallel work cannot collide. Modules export a `register(app, deps?)`
registrar and/or pure engine functions with injectable deps; use only
existing db.ts exports (getHomeCards/saveHomeCard/getMemories/
listMailMessages/getWallet/runAgentTurn from agent.ts, etc.).

- **A. Proactive Action Buttons** — `server/proactiveActions.ts`
  Tool-free model pass (same pattern as panelFollowUp `decide`) over accepted
  memories + local mail + wallet txns + open action-items → proactivity_card
  Home cards whose buttons already execute via POST /api/home/cards/:id/action.
  Caps: ≤5 active generated, dedupe by title/topic, honoured dismissals,
  sensitive-content rejection, default null. Scan endpoint + injectable decide.
- **B. Paced follow-ups** — `server/pacedFollowUps.ts`
  Multi-step queue: `schedulePacedSteps({conversationId, steps:[{prompt, delayMs|dueAt, label}]})`,
  `runDuePacedFollowUps(now)` runs due steps through runAgentTurn with NO_MSG
  suppression (reuse isNoMsgResponse), one step per tick per chain, persisted
  via an injectable store port (default in-memory + JSON file under data/ is
  NOT allowed — use existing db kv helpers if present, else in-memory with
  port). This is the movie-ticket→parking→QR pacing primitive.
- **C. Text channel** — `server/textChannel.ts`
  Provider-agnostic inbound webhook (JSON {from, body, providerMessageId?}),
  shared-secret check from env, idempotent by providerMessageId, runs agent
  turn into the mapped conversation, outbound POST to MARK_TEXT_WEBHOOK_URL
  only when configured — otherwise message stored with delivery:'queued' and
  the API says so (never fake-sent). Setup status endpoint.
- **D. Spending watch + receipt actions + order watcher** — `server/spendingWatch.ts`
  Pure analysis over wallet transactions: merchant-median sudden-increase
  flags, recurring-charge (subscription) detection, unused-subscription
  heuristic; emits Action Button cards (prompt: cancel/return/negotiate via
  agent + approval gates). Cashback accrual helper applied by order-pay
  integration point. Order-status watcher tick with injectable fetcher
  (default: honest 'unknown' — no fake delivered states).
- **E. Specialty auto-learn + Handoff² composites** — `server/specialtyLearn.ts`
  (1) `compressActions(actions)`: find repeated contiguous subsequences
  (≥2 occurrences, ≥2 actions) → composite action; `expandActions` inverse;
  replay-equivalence property. (2) `considerSpecialtyCapture({name?, actions, ok})`:
  pure proposer returning a Specialty draft when a successful batch ≥3 steps
  repeats a known signature or is explicitly named — wiring into handoff.ts
  saveAsSpecialty is central integration.
- **F. Usage metering + auto-topup + plan fix** — `server/usageMeter.ts`
  Per-subsystem counters with injectable store port, plan table matching Mark
  (free 1x, pro2 $20 2x, pro3 $100 10x, pro4 $200 20x — current index.ts map
  is wrong and fixed centrally), `checkUsage(subsystem, plan)` → allow/block
  with honest reason, auto-topup config {enabled, amountCents, ceilingCents}
  with guard `balance+amount ≤ ceiling` and approve-before-charge semantics.
- **G. Lifecycle lite** — `server/conversationLifecycle.ts`
  Archive/unread state via injectable store port over conversations,
  feedback submissions (local table via exported db if available else port),
  rooms-lite (create room = share token → conversationId mapping, join by
  token), delete-all export/erasure helper, feature-flag persistence for
  browser_recording_mode/training_consent. Real RBAC/orgs/devices registry
  deferred with reasons recorded in module header.

## 4. Central integration checklist (after subagents return)

1. Register each module in server/index.ts; add tool entries to
   MARK_TOOL_GROUPS (server/agent.ts) AND mark_tools.py together (tests/mark.test.ts fails by design otherwise).
2. Fix plan map in POST /api/billing/plan to free/pro2/pro3/pro4 Mark pricing;
   wire usageMeter check into agent turn + handoff/research/voice entries.
3. Wire specialtyLearn into handoff.ts (capture + composite expand on replay).
4. Wire spendingWatch cashback into POST /api/conversations/:convId/order/:msgId/pay.
5. `npm run build`, targeted tests per slice, full `npm test`, restart via
   scripts/mark-app.sh --check only when idle, live smoke per slice.
6. Update ARCHITECTURE.md + docs/premium-polish-goal.md progress log.

## 5. Explicit non-goals

Training a CUA model or quoting benchmark scores as Mark's own; issuing a
real payment card (Lead Bank/Visa/Stripe) — Mark Card stays a local wallet
with approval-gated order pay; Apple iMessage proprietary API (closed) —
Slice C is the open-protocol equivalent; fake order/bill/delivery data;
loosening browser/CAPTCHA/OS-input safety gates to make tests pass.