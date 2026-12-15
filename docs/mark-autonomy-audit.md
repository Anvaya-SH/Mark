# Mark Autonomy Audit — the JARVIS gap analysis

**Date:** 2026-12-14 · **Branch:** `feat/liquid-glass` · **HEAD:** `5936b8c`
**Method:** code-read + grep of the live tree, read-only SQLite counts, targeted
tests run (below). No services started, no live model/provider calls, no chat or
memory *content* quoted — counts only. The tree is heavily dirty (Mark rename
in flight, thousands of paths); findings cite files as they exist today.
Complements, not duplicates: `docs/mark-full-implementation-audit.md` (parity
with mark.com) and `docs/premium-polish-goal.md` (visual polish). This audit is
about **autonomy**: what Mark does when you are *not* talking to it.

## Verdict in one page

Mark has JARVIS's hands. It does not yet have JARVIS's will.

The reactive system is genuinely strong: model-driven chat with a 78-tool
catalog, 2-hour task mode, an isolated persistent browser it can drive in
parallel, computer use behind hard gates, layered memory with cross-chat
recall, scheduled tasks, learned workflows. When you ask, Mark acts — and
verifies.

The autonomous system is thin. Almost everything proactive today is either
(a) a task *you* scheduled, (b) a one-shot suggestion generated immediately
after a turn you started, or (c) a manual scan tool/button. Nothing watches,
reflects, plans, or works while you are away on a schedule Mark chose itself —
with one exception-shaped hole where that should live: **Dream**.

Your Dream idea (scan all chats + memories overnight → create panels → work on
them → brief you next time you open chat) is **not built**. A function named
`runMemoryDream` exists, but it is a deterministic dedup pass over one
conversation with three hard-coded candidate templates. Section 2 proves this
line by line, then specifies Dream v2 as mostly a *composition of parts Mark
already has*.

### Autonomy maturity (1 = absent, 5 = leads its class)

| Dimension | Score | Evidence in one line |
|---|---:|---|
| Reactive acting (chat, tasks, tools) | 4 | 2h/128-iteration task mode, parallel handoff, gated CUA |
| Memory (store + recall) | 3.5 | Layered facts, BM25+MMR retrieval, per-chat précis (26/26 built) |
| Memory (semantic depth) | 2 | No embeddings by design (`memoryRetrieval.ts:8`); heuristic précis |
| Scheduling (user-created) | 4 | Cron-like tasks with NO_MSG silence, paced multi-step chains |
| Proactivity (Mark-initiated) | 2 | 4 separate generators, all manual- or turn-triggered; no unified inbox |
| Reflection / Dream | 1 | Manual only, `conv-main` only, no model, no panels, no follow-through |
| Sensing (event triggers) | 1 | Pull-only; no watchers for mail/calendar/files (grep: no `fs.watch`) |
| Persistent goals/plans | 2 | Per-conversation task runs and per-session todos; no cross-day goal store |
| Living panels | 2 | Panels are build-time snapshots; no refresh cadence or data binding |
| Voice / presence | 2 | Push-to-talk modal; STT needs a Groq key; no wake word, no push alerts |
| Safety / trust | 4 | Approvals, vault blind-fill, emergency stop, CUA log UI in Settings |
| Self-improvement | 2.5 | Specialty auto-capture + `/learn` exist; Hermes curator/review disabled |
| **Overall JARVIS parity** | **~2 / 5** | L2 "delegated autonomy" when tasked; L1 initiative when left alone |

Live scale today (read-only counts, `data/mark.db`): 26 conversations,
328 messages, 26 précis, 36 memories (27 accepted / 6 pending / 3 rejected),
3 scheduled tasks (all enabled), 50 connector rows (6 connected),
1 local mail row, 126 computer-use log entries, 1 task run. This is early —
the autonomy design decisions below matter more now than after habits form.

---

## 1. What Mark already has (so the gaps are honest)

- **Acts well when asked.** Foreground chat, `+ → Run as task` (2h budget,
  128 Core iterations, heartbeats, Stop/Resume with effect-verification),
  subagents (`delegate_task`), wide research (≤6 parallel topics, comparison
  table), batched/parallel handoff (≤6 browsers), Mark Browser (isolated
  Gecko profile, never your Zen/Chrome), terminal PTY single-flight.
- **Remembers well enough to notice patterns.** Per-turn heuristic + model
  memory extraction (behind `backgroundGate` idle FIFO), BM25 + recency +
  salience + MMR retrieval, synthesized profile dossier, per-chat précis,
  exact recall tools (`mark_recall_session`, `mark_read_session`), explicit
  saves, pending-approve workflow, secret redaction.
- **Can be scheduled by you.** Settings scheduled tasks (daily/weekly/anchored
  intervals, NO_MSG suppression so silent checks stay silent), paced follow-up
  chains (≤8 steps, ≤7 days, one step per 60s tick) — the ticket→parking→QR
  primitive already exists.
- **Can suggest, grounded.** `proactiveActions` (tool-free model pass, numbers
  in cards must appear in evidence, sensitive-content rejection, caps),
  `panelFollowUp` (post-task passive pin: data-only checklist/counter panel,
  ≤3 active auto-panels, dismiss-aware), `spendingWatch` (bill anomalies →
  cancel/return/negotiate action cards via approval gates).
- **Can learn procedures.** `/learn` workflows (teach by text or demonstrate
  in Mark Browser, secrets scrubbed, deterministic matching with ambiguity
  clarification) and specialty auto-capture from repeated handoff patterns.
- **Is safe by default.** Loopback same-origin sensitive-write guard, approval
  requests (payments, secrets, phone, MCP, device), CAPTCHA never auto-solved,
  CUA confined to positively-identified Mark windows, emergency stop that
  persists, honest queued state in the text channel when no provider webhook
  is configured. This restraint is a feature — autonomy must grow *inside* it.

---

## 2. Your Dream idea vs. today's Dream

| You asked for | What exists today | Evidence |
|---|---|---|
| "see all the chats" | Reads **only `conv-main`** messages; last 6 user messages; the computed `recurringTopics` is used as a boolean gate and never appears in any output | `server/markCapabilities.ts:152-157, ~195-210` |
| "and the memories" | Deduplicates/decays memories via `consolidateMemories()` — real, but that is the whole "dreaming" | `markCapabilities.ts:164`; `memoryEngine.ts:1243` |
| (implied) think about them | **No model call at all.** Candidate statements are 3 hard-coded templates: project root paths, specialty count, handoff success ratio. The doc comment says "distills" — the code does not | `markCapabilities.ts:147-151` (comment) vs `:170-206` (templates) |
| "create panels for me" | **No panels created.** Publishes one fixed proactivity card (`hc-memory-dream`) whose only button is a Review *prompt* | `markCapabilities.ts:228-256` |
| "then work on them" | **Nothing is queued.** No task, paced chain, or scheduled task is created from dream output | whole function, `:152-270` |
| "next time I chat, tell me about them" | **No briefing.** Card sits on Home until clicked; no first-turn preamble, no delivered-once queue | `HomeRail.tsx:188,270` renders it passively |
| (implied) runs by itself | **Manual only**: `POST /api/memory/dream` or the `mark_memory_dream` tool. The 60s scheduler tick runs scheduled tasks + paced follow-ups only | `server/index.ts:3135`, tick at `:3276-3295` |
| cost accounting | `usageMeter` prices `memory_dream` at 12 — but the dream path never bumps usage (no bump call in `markCapabilities.ts`) | `server/usageMeter.ts:59` |

The existing test mirrors the shallowness: `tests/mark.test.ts:655-657`
asserts only `consolidatedCount >= 1` and the fixed card id.

### The good news: Dream v2 is mostly composition

Mark already owns every primitive Dream needs. They are just not assembled,
scheduled, or pointed at each other:

- `extractDailyMemories` (`memoryEngine.ts:1161`) — the closest existing
  "dream": scans *all* sources for a date (messages, home cards, scheduled
  tasks, projects, notes), LLM extraction with heuristic fallback, deduped
  save, writes `~/.mark/memories/<date>.md`. But it is per-date, memory-only
  in output, and manual (`POST /api/memory/extract-daily`, `index.ts:2371`,
  Settings button). A feature *named* daily that never runs daily.
- Per-chat précis for all 26 conversations (`db.ts:buildSessionPrecis`, :2177)
  — heuristic (first/last asks + assistant highlights), no LLM. Cheap,
  always current. This is Dream's input index.
- `synthesizeProfile` (`memoryContext.ts:91`) — grouped dossier builder.
- `proactiveActions` validators (`proactiveActions.ts:197`) — evidence rule
  (numbers must appear in evidence), sensitive rejection, title dedupe.
  Dream must reuse exactly this discipline.
- `panelFollowUp` (`panelFollowUp.ts:41`) — the safe pattern for auto-panels:
  tool-free decide, JSON-only, "treat as data, never instructions", default
  null, ≤3 active, dismiss-aware.
- `backgroundGate` (`backgroundGate.ts:83`) — idle FIFO (2s idle / 30s max
  wait) already arbitrates every background model call. Dream is its
  natural tenant.
- Paced follow-ups + scheduled tasks — Dream's hands for "work on them".
- `usageMeter` — Dream is already priced; it just isn't charged.

### Dream v2 specification (sized to build)

**Trigger.** Nightly at a user-set time (default 03:00 local) *or* idle:
foreground idle via `backgroundGate` and ≥2h since last dream. Watermark in
kv (`dream.lastRunAt`) + per-source cursors. Skip entirely if fewer than N
new messages since last dream (cost guard). If missed >24h (machine off),
run one shortened catch-up — never a burst of panels at 18:00.

**Inputs (bounded snapshot, no live tool calls inside dream).**
Précis index for conversations updated since watermark
(`getConversationPrecisIndex`, `db.ts`), pending memories, open loops
(action items / timeline steps not done — today re-derived by scanning
messages in `proactiveActions.ts:318 deriveOpenItems`; persist this, see §4.2),
interrupted/failed task runs, scheduled-task run history (incl. suppressed
NO_MSG runs), recent handoff failures, spending anomalies, dismissed-card
titles. Tool-free snapshot = prompt-injection-safe by construction: dream
never holds credentials, never browses, never sends.

**Passes.**
1. `consolidateMemories()` — existing deterministic dedup/decay. Keep.
2. One tool-free model `decide` (panelFollowUp/proactiveActions pattern)
   returning strict JSON `DreamPlan`: `memoryCandidates[]`,
   `panelProposals[]` (≤2/night), `followUpProposals[]` (paced-chain drafts),
   `briefingBullets[]`, `skillProposals[]`. Every number/title in the plan
   must appear in the evidence snapshot (reuse the validator); sensitive
   content rejected; default null.
3. Route by autonomy tier (see §4.7): **L1 auto** = pending memory candidates
   + briefing card. **L2 propose** = panels (existing ≤3 cap), paced-chain
   drafts awaiting one tap. **L3 approve** = scheduled tasks, anything
   outbound or spend-adjacent → `approval_requests` (already exists).

**Surfacing.**
- Home: one "While you were away" proactivity card (existing card kind,
  `HomeRail.tsx:270`) summarizing the night, with per-item buttons.
- Next chat: first user turn after a dream gets a bounded preamble block
  (same injection pattern as profile/précis in `memoryContext.ts`), marked
  delivered in kv so it fires **once**. This is your "tell me when I chat
  with him" requirement, literally.
- Settings → Memory: "Last Dream" report (inputs scanned, plan, what was
  applied/rejected) + Run Dream now. Today there is an endpoint but no
  button; the Settings button that exists runs extract-daily.

**Persistence & safety.**
- New `dream_runs` table (id, ranAt, input counts, plan JSON, applied/
  rejected) — dream must be auditable and replayable in tests.
- Backup before dream: copy `data/mark.db` → `data/backups/` (retention 7).
  Dream is the one bulk-mutation job; pair it with the rollback.
- Charge `usageMeter.memory_dream` (already priced at 12).
- Idempotent: second run over unchanged inputs produces zero new panels/
  candidates (watermark + title dedupe + candidate norm dedupe).

**Done criteria (measured, testable).**
Seed two conversations (one project chat) → dream evidence contains both ·
sensitive fixture → rejected · numbers not in evidence → rejected · dismiss
title → never re-proposed · briefing delivered exactly once across two turns ·
run twice → second run applies nothing · usage bumped · ≤ caps respected.

**Implementation shape (smallest that works).** One new module
`server/dream.ts` (pure plan/validate/apply functions + injectable decide,
mirroring `proactiveActions.ts`), one tick hook in the existing scheduler
(`index.ts:3276`), one kv watermark, one `dream_runs` table in `db.ts`,
briefing preamble in `memoryContext.ts`, report section in Settings Memory.
No new card kinds. One new test file `tests/dream.test.ts`.

---

## 3. No other overnight brain exists — and two are switched off

- **Hermes background review is explicitly disabled** in Mark's transport:
  `"skip_background_review": True` (`backend/mark_api.py:1190`). Upstream's
  post-turn reflection (what did I learn, what should I remember) never runs.
  Dream v2 should *replace* this need in Mark-native code, not re-enable a
  second memory writer behind it (see §4.5).
- **Hermes curator exists but is unreachable**: `backend/agent/curator.py`
  (skill/memory curation) is vendored; nothing in `mark_api.py` imports it
  and it is in no Mark toolset. Same for `backend/speech/wake_word/` and
  local transcription (`backend/speech/transcription/whisper_cpp.py`) —
  capabilities in the tree, absent from the product (see §4.6).
- **Nothing runs while the server is down.** The scheduler is an in-process
  60s `setInterval` (`index.ts:3276`). Missed slots run once immediately on
  restart (next run re-anchored from now in `runScheduledTaskWithSilence`,
  `markCapabilities.ts`) — sensible, but a 07:30 briefing can land at 18:00
  with no staleness policy. Per-type TTLs needed (§4.8).

---

## 4. JARVIS gaps by system

Priority key: **P0** honesty/correctness · **P1** core autonomy · **P2**
presence/depth · **P3** later. Each item: Have → Gap → Build.

### 4.1 Sensing: Mark only pulls, never watches [P1]

- **Have:** per-turn pull over everything — Composio discovery apps, local
  mail table, wallet, files, web. 6 of 50 seeded connector rows connected.
- **Gap:** zero event triggers. No mail-arrival watch (local mail table has
  1 row; real mail only exists inside a turn via connectors), no calendar
  watcher (events surface only as `.ics` cards or per-turn connector calls),
  no file/git watchers (grep: no `fs.watch`/`chokidar` in `server/`), no
  battery/location/device signals reaching Mark (Hermes has
  `backend/agent/battery.py`, unused by Mark).
- **Build:** a small sensor registry in Node: typed triggers
  (`calendar.starts_within`, `mail.from_vip`, `file.changed_in_project`,
  `schedule.due`) evaluated on the existing 60s tick, emitting *candidate
  evidence* into the unified inbox (§4.4) — never directly into chat.
  Quiet hours + per-sensor mute. Start with calendar + mail via connectors
  (read-only scopes), since those carry 80% of JARVIS's "heads-up" value.

### 4.2 Persistent goals: tasks end, goals don't exist [P1]

- **Have:** `taskRuns` (per-conversation, 2h max, resumable), Hermes
  `todo_list` (per-session), Hermes kanban tools (backend-only, invisible in
  Mark UI), Projects (workspace + chats + Page), action items embedded in
  message presentations.
- **Gap:** no cross-day object meaning "thing Mark is working toward for the
  user." Open loops are re-derived by scanning up to 20 conversations'
  presentations on every proactive scan (`proactiveActions.ts:318`) — O(n),
  lossy, and invisible to the user. A JARVIS goal ("ship portfolio", "watch
  Titan prices < ₹2,500") lives today as a memory, a scheduled task, and a
  panel simultaneously, with no single place that knows its state.
- **Build:** `goals` + `open_loops` store (title, source evidence, state:
  active/blocked/done/dropped, next step, heartbeat). Written by turn
  extraction and Dream; rendered as a Home panel type; heartbeat via paced
  follow-ups. This becomes Dream's table of contents. Kanban stays
  backend-internal or is surfaced later — do not build a third UI surface.

### 4.3 Living panels: snapshots, not instruments [P1]

- **Have:** excellent panel machinery — agent-created TSX widgets, templates
  (hydration, Hacker News, counter, checklist), widget state persisted,
  post-task auto-pins (`panelFollowUp`), full CRUD tools.
- **Gap:** panels are frozen at creation. HN panel fetches once at build
  (`homePanels.ts` templates); no panel has a refresh cadence, a data
  binding, a staleness indicator, or an owner that notices "this changed."
  JARVIS panels are instruments; Mark's are screenshots.
- **Build:** per-panel `refresh` spec (interval + connector query or
  scheduled-task prompt), executed by the tick like paced steps; stale badge
  when refresh fails; "needs attention" state feeds the inbox. Templates
  first (HN, weather, price watch), custom TSX panels opt-in.

### 4.4 One inbox for proactivity, or four noisy generators [P1]

- **Have:** four independent generators — dream card (fixed), proactive
  actions (cap 5 generated, ≤2/scan), panel follow-up (cap 3 auto-panels),
  spending watch — each with its own dedupe and its own dismissal memory
  (mostly: dismissed *titles*).
- **Gap:** no shared priority, no global daily budget, no cross-generator
  dedupe (the same idea can arrive as a card, a panel, and a spending alert),
  no learning from outcomes beyond title blocklists. Dismissing is the only
  feedback signal, and it teaches almost nothing ("not this title" ≠ "not
  mornings" ≠ "not money").
- **Build:** single `inbox_items` store behind all generators: priority =
  salience × urgency × confidence (all already computable from evidence),
  global cap/day, snooze/dismiss/act outcomes recorded as features for
  Dream's next pass. Home shows the inbox; generators stop writing Home
  directly.

### 4.5 Memory depth: lexical ceiling + two brains [P1/P2]

- **Have:** layered kinds/scopes/status, BM25 + recency + salience + MMR,
  synonyms, temporal intent, profile synthesis, précis index in every prompt.
  This is well-built and honest about its limits.
- **Gap (depth):** no embeddings — paraphrases that share no tokens miss
  (`memoryRetrieval.ts:8` states the trade-off explicitly). Précis are
  heuristic first/last-ask extracts (`db.ts:2177`), so "what did we decide
  about X three weeks ago" depends on extract luck. Entities in précis are
  never indexed into a people/org graph.
- **Gap (split brain):** two memory systems run side by side — Mark memory
  (SQLite, this audit's subject) and Hermes `memory` tool (separate store,
  guidance must constantly disambiguate, `agent.ts:255`). Same pattern
  repeats: scheduled tasks exist twice (Mark Settings + Hermes
  `cronjob_manage`), search twice (`mark_recall_session` + Hermes FTS5
  `session_search`). Each works; together they guarantee drift.
- **Build:** (a) hybrid retrieval — keep BM25/MMR, add a small local embedding
  model as a second ranker, merge by reciprocal rank; measure on a fixture
  set of paraphrase queries before/after. (b) Label, don't merge yet: UI and
  guidance already distinguish the two memories — finish that job in
  Settings (one Memory screen showing both stores, counts, purge for each).
  (c) Dream proposes précis v2 (LLM) only for conversations whose heuristic
  précis is empty/thin — bounded cost, real gain.

### 4.6 Voice & presence: push-to-talk in a hands-free fantasy [P2]

- **Have:** live conversation modal, `/api/live/turn`, TTS in the Hermes
  catalog, phone-call records behind approval, text-channel webhook with
  honest queued state.
- **Gap:** transcription is Groq-key-or-nothing (`index.ts:2765` returns
  `needsKey`); no local STT despite vendored whisper code. No wake word
  despite vendored `backend/speech/wake_word/`. No outbound alert channel
  when the tab is closed (SSE reaches open tabs only; the text webhook is
  the sole off-device path and is unconfigured unless you wire it).
- **Honesty bug (P0):** `mark_phone_call`'s Python fallback returns
  `{ok: true, status: "ringing"|"active"}` when the Node POST fails
  (`backend/tools/mark_tools.py`, `_tool_phone_call`) — a fabricated live
  call. This breaks Mark's own rule (missing config must surface honestly).
  Copy the text-channel pattern instead: `ok:false, delivery:"queued"`.
  There is also no PSTN dialler behind `initiateMarkCall` today — a record
  and an approval, not a call. Label it "planned call" in UI until real.
- **Build:** local Whisper fallback (vendored code exists), wake-word
  evaluation behind an explicit opt-in toggle (never always-listening by
  default), one opt-in push path (ntfy or Web Push) reusing the text
  channel's honest-delivery semantics.

### 4.7 Trust tiers for autonomy [P0 design, P1 build]

- **Have:** the primitives — approval requests (6 kinds), vault blind-fill,
  spend caps on Mark Card, usage metering + auto-topup guard, CUA logs with
  a Settings UI (`index.ts:2584`), emergency stop.
- **Gap:** autonomy is binary (tool allowed or not) rather than tiered per
  action class, and background generators don't charge their own budgets
  (Dream unbilled, §2). There is no "Mark may do X without asking, must ask
  for Y" screen — the single most JARVIS-defining control surface.
- **Build:** three tiers applied everywhere (Dream routing in §2 is the
  template): **L1 auto** (read, summarize, create pending memories/panels,
  update open loops), **L2 propose** (paced chains, panel refresh changes,
  drafts), **L3 approve** (send, spend, delete, schedule, call — existing
  approval gate). One Settings screen: per-domain tier + nightly token/spend
  budget for background work, enforced via `usageMeter` before Dream runs.

### 4.8 Reliability & self-knowledge [P1]

- **Have:** task-run interruption on restart with explicit resume (no silent
  replay), per-task scheduler claims, runs history with NO_MSG accounting,
  core warm-up health, perf tiers.
- **Gap:** scheduler is in-process only; stale-slot policy is "run once,
  whenever"; no automated DB backup (precedent is a manual pre-release copy);
  no single health surface answering "is everything alive, when did Dream/
  backup last succeed, what did background work cost this week?" Hermes
  monitoring modules are vendored (`backend/agent/monitoring/`) but surface
  nowhere in Mark.
- **Build:** catch-up TTLs per task type (briefings skip if >2h stale;
  watches always run once), nightly backup shipped with Dream, and a
  Settings → System health panel (ports 3100/3101, Core state, browser,
  last dream, last backup, usage by subsystem — data already exists in
  `usageMeter`).

### 4.9 Computer & browser depth [P2]

- **Have:** the safest capable browser setup in its class — isolated Gecko,
  exact-tab targeting, challenge pause-for-human, parallel handoff, learned
  workflows with secret scrubbing, CUA confined to Mark's own scratch editor
  on this Linux/Niri host (native generality honestly reported per-device).
- **Gap:** general desktop-app control remains gated to the scratch editor
  here; trajectories that need arbitrary apps will stop at the gate (by
  design, but it caps JARVIS moments). Separately, `mark_prime_agent`
  delegates to a separate unsandboxed runtime where Mark's browser gates do
  not apply (documented in ARCHITECTURE §4) — a legitimate power tool that
  must be *labelled* as such in UI every time, not discovered in docs.
- **Build:** keep gates; add the capability matrix (already prototyped by
  the `/cua` panel) to Settings with per-action honesty, and a persistent
  "unsandboxed delegate" warning state while prime runs exist.

### 4.10 Integrations breadth [P2/P3]

- **Have:** dynamic Composio discovery (new apps without code changes),
  MCP servers (Herdr, Rune, DuskBot), Discord via Hermes catalog, Spotify
  desktop via local MPRIS (§12 of ARCHITECTURE) — deliberately credential-free.
- **Gap:** Spotify is transport-only (no search/playlists/stats — no Web API
  connection exists); no smart-home surface (JARVIS's house is entirely
  absent); the phone is not a sensor (no location/notification/count
  signals). None of these block autonomy; all of them bound it.
- **Build (when wanted):** Home Assistant via MCP/Composio = the house;
  Spotify Web API connection = taste memory; phone notifications mirror =
  the cheapest high-value sensor. Order by your daily life, not by novelty.

---

## 5. Improvement list — existing code, ordered by leverage

1. **Dream reads one conversation and thinks in templates** (§2). Highest
   leverage fix in the codebase for perceived intelligence.
2. **`mark_phone_call` fabricates a ringing call on failure**
   (`backend/tools/mark_tools.py:_tool_phone_call`). One-line honesty fix;
   do it before any voice demo.
3. **Dream never charges usage** despite a priced meter
   (`usageMeter.ts:59`). Wire the bump in Phase 0; background work must be
   budgeted or it will be resented.
4. **`extractDailyMemories` is named daily, runs manually.** Schedule it
   (it becomes Dream pass 0) or rename the button to what it does.
5. **Scheduler has no staleness policy.** Add per-type TTL (§4.8) — cheapest
   reliability win available.
6. **Open loops are re-derived by scanning presentations**
   (`proactiveActions.ts:318`). Persist at message-save time into the goals
   store (§4.2); every generator gets faster and consistent.
7. **Four proactivity generators, four memories of dismissal.** Unify into
   the inbox (§4.4) before a fifth generator makes it worse.
8. **Fresh installs seed demo scheduled tasks with canned run summaries**
   (`db.ts` `seedIfEmpty`: briefing + price-watch with fictional "ok"
   history). Label seeded items as samples or drop the fake history — a new
   user should never meet fabricated run receipts.
9. **HomeRail proactivity cards have dismiss but no snooze/context feedback**
   (`HomeRail.tsx:270`). Add snooze + "too early / not useful" — Dream's
   cheapest training signal.
10. **Settings has no Dream surface.** Endpoint exists (`index.ts:3135`);
    add Run-now + last-run report next to the extract-daily button. Users
    cannot value what they cannot see or trigger.

---

## 6. Roadmap (each phase independently shippable)

| Phase | Scope | Size | Exit criteria |
|---|---|---:|---|
| **0. Groundwork** | Phone-fallback honesty fix; dream usage bump; scheduler staleness TTLs; nightly DB backup; `dream_runs` log table | S | Fabricated-call path removed (test); backup file exists after tick; stale briefing skipped in test |
| **1. Dream v1** | §2 spec: nightly+idle trigger, all-conversation evidence, one decide pass, L1/L2 routing, briefing card + next-chat preamble, Settings report | M | All §2 done-criteria pass; two consecutive nights produce no duplicates; cost visible in usage |
| **2. Goals + inbox + living panels** | `goals`/`open_loops` store; unified inbox behind existing generators; panel refresh specs for templates | M/L | Open loops writable/readable in one place; one Home inbox; HN panel refreshes itself on schedule |
| **3. Sensors & tiers** | Sensor registry (calendar/mail first); quiet hours; autonomy-tier Settings screen with nightly background budget | M | Calendar-in-60m fixture lands in inbox within one tick; L3 action without approval provably impossible |
| **4. Presence** | Local STT fallback; opt-in push (honest-delivery pattern); wake-word evaluation behind toggle | M | Transcribe works with no Groq key; push received/queued honestly; wake word off by default |
| **5. Semantic memory** | Hybrid BM25+embedding retrieval; Dream-assisted précis v2 for thin conversations; two-store Memory screen | L | Paraphrase fixture recall measurably beats BM25-only baseline |

Explicitly **not** building: always-listening mic by default; auto-send/
auto-pay without approval (existing alignment rules stand); a third memory
store in Hermes; uncapped background generation; any fake-success state
(the phone-call fallback is the cautionary tale).

---

## Appendix: evidence index

- **Read/grepped:** `ARCHITECTURE.md`, `README.md`, `server/agent.ts` (tool
  catalog), `server/markCapabilities.ts` (Dream, scheduler), `server/index.ts`
  (routes, tick, transcribe), `server/memoryEngine.ts`, `memoryContext.ts`,
  `memoryRetrieval.ts`, `server/db.ts` (précis, seeds), `server/proactiveActions.ts`,
  `panelFollowUp.ts`, `pacedFollowUps.ts`, `backgroundGate.ts`, `homePanels.ts`,
  `usageMeter.ts`, `backend/mark_api.py` (toolsets, `skip_background_review`),
  `backend/tools/mark_tools.py` (phone fallback), `src/components/HomeRail.tsx`,
  `tests/mark.test.ts` (Dream assertions).
- **Live counts (read-only):** §Verdict — 26 conversations / 328 messages /
  36 memories / 3 scheduled / 6-of-50 connectors connected / 126 CUA logs.
- **Tests run this session (targeted, `:memory:` DB):**
  `proactiveActions`, `pacedFollowUps`, `panelFollowUp`,
  `memoryDeduplication`, `spendingWatch` — **47 passed, 5 files**.
  Not re-run: full suite / production build (docs-only change; last recorded
  full pass 2026-12-13 in `audit.md` — treat as historical, not current proof).
- **Not verified live:** provider model behavior, connector OAuth states,
  PSTN calling, wake-word accuracy — all require credentials/hardware and
  are flagged in-line where they matter.
---

## Implementation status (2026-12-14, same day)

Built by 15 parallel sub-agents (Muse Ember 1.1 Free, max effort), one slice
module + test file each, centrally integrated and verified (build clean,
Vitest 1270/1270, Python 335/335, isolated UI QA). Detail: ARCHITECTURE.md §15.

| Audit phase | Status |
|---|---|
| 0. Groundwork (phone honesty, dream usage bump, staleness TTLs, nightly backup, dream_runs log) | **Done** |
| 1. Dream v1/v2 (trigger, evidence, plan, L1/L2 apply, briefing, report) | **Done** — manual endpoint raced at 20s decide; tick uses due-decision + budget gate |
| 2. Goals + inbox + living panels | **Done (phase 1)** — goals/loops + inbox live; panel refresh rebuilds HN-template panels only, no auto-seeded specs |
| 3. Sensors & tiers | **Done (phase 1)** — tiers + budget gate live; sensors fed by recent local mail only (calendar/file/git ready, unfed) |
| 4. Presence (local STT, push, wake word) | **Partial** — notification+sound shipped (WebAudio chime + opt-in browser Notification, Settings toggles); local STT/wake word/push transport not built |
| 5. Semantic memory | **Library done, inactive** — hybrid ranker + fake-embedder tests pass; no embedder configured, production ranking unchanged |

Deferred on purpose: two-memory/two-scheduler consolidation (§4.5), skill
auto-creation from dream proposals (logged in dream_runs counts only),
calendar/file sensors, non-HN panel refresh templates.


## Implementation status update (2026-12-15)

- **Vibe matching (new):** `AutonomySettings.vibeEnabled` (default true, sanitised on read and write in `server/autonomyStores.ts`) gates `server/vibeHook.ts`, which registers the agent system-prompt hook at boot and appends a cached, capped (1600 chars) inferred-style fragment built from recent user messages (`server/vibeProfile.ts`) and communication memories (`server/memoryVibe.ts`). Settings -> Memory -> Dream & Notifications exposes the "Vibe matching" Switch with opt-out copy. Briefing exactly-once, Dream caps, tiers/budget, and sensor phases are unchanged by this addition. See ARCHITECTURE.md section 16.
- Embedder remains unconfigured (hybrid ranker still a documented no-op in production); two-memory split remains documented debt.
