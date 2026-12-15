# Mark Premium Polish — Component Goal

Rule (from user, 2026-12-11): ONE component at a time. Polish it against
Mark's measured values, verify visually (screenshot +, where motion is
involved, the WAAPI recorder), then move to the next. No bulk restyles.

"Best version possible" = Mark matches Mark's measured geometry, motion
timings and restraint on every surface, while keeping Mark's extra buttons
and features (restyled into Mark's flat language, never removed).

## Current goal · 2026-12-12

Make the everyday Home → chat → follow-up flow feel calm and precise. Keep
the sky visible between flat surfaces, let the content lead, and show
secondary controls on intent. Verify the real control bounds, including
320–390px phones, 768–1024px tablets and ≥1280px desktop. No overlapping
navigation, no covered composer, no message reflow on hover, and one scene
clock that also respects reduced motion and the low tier.

Follow-up audit queue (verify each against the running app before editing):

- Projects: make Preview useful below the split-pane breakpoint and provide
  a route back to the project list from a narrow locked project.
- Settings detail pages: check that long fields, switches and choices remain
  usable at phone widths without shrinking the controls.
- Dialogs: keep Tab inside the active panel, name the dialog and restore focus
  on Escape. Check the workspace tabs and search results on phones.
- Widgets: verify the fold mask height, low-tier blur and fold duration.

## Component checklist (in order)

1. [x] Composer (message box) — no focus outline box, placeholder rotation
       smooth (no layout shift, fast exit on typing), mic/send morph,
       bare glyphs inside the pill, flat fill + hairline.
2. [x] Button system — clear buttons read as buttons (subtle fill + hairline
       ring like Mark's filled circles), bare variant only inside filled
       containers, white/inverted primary, 120ms press.
3. [x] TopBar — 48px circles, tab pill wipe (200ms scene clock), session
       switcher + new-chat kept, avatar kept.
4. [x] HomeRail — 420px transparent rail, cards flat (no border/glass),
       proactivity chips Mark-style, collapse lockstep 200ms.
5. [x] Messages — opacity-only entrances (agent 500ms / user 400ms),
       split-tile working indicator, Read receipt 200ms blur swap, narration pill.
6. [x] Chat cards (product/data/metric/action/page) — flat surfaces,
       image hover, fold/expand 200ms scene, slide-to-confirm, lightbox.
7. [x] Projects — 248x58 radius-12 rows, ghost "New project", white pill CTA,
       folder chip, lock gate.
8. [x] Settings hub + sections — 548px column, 56px rows, grouped flat
       cards, serif plans, switches/checkboxes/sliders/accordion/date reel.
9. [x] Search + dialogs + menus + toasts — blur-the-scene backdrop,
       320ms overshoot enter / 200ms exit, flat panels.
10. [x] Workspace modal (terminal/browser/vault) + live conversation modal.
11. [x] Widget runtime cards + fold mask.
12. [ ] Final pass — full-app screenshot tour vs Mark, recorder timing audit,
        npm run build + full test suite.

## Mark measured references (mark.com/chat, 2026-12-11)

- Scene clock: 200ms, one custom ease for rail/chat/composer/tab-pill.
- Composer: 48px pill, textarea 15px, pad 14.5/16, glyphs bare 32px,
  send = white circle appears when text present.
- Placeholder: exit 700ms blur+fade, enter 240ms; cycles suggestions.
- Buttons: icon circles 48px filled rgba(29,29,31,.616); home toggle =
  white circle when active; primary = white pill, dark text.
- Tabs: container 48px pad 2, items 44px pad 0 20, 15px/500; white layer
  clip-wipes between segments in 200ms.
- Rail 420px, chat column 512px centered in remaining space, cards flat.
- Bubbles: radius 24, pad 14.5/16, 15px/19px, agent .7 alpha / user .3-.38,
  no border, no blur. Enter = opacity only (agent 500ms custom curve).
- Thinking: 4 dots 1450ms stagger 203ms; dots fade 585ms out, Read
  receipt 200ms blur-in.
- Settings: 548px column, 56px rows pad 20, Sign Out full-width 50px pill.
- Search: scene blur(4px+), centered 620px pill, enter 320ms overshoot.
- Mode/theme crossfade .8s cubic-bezier(.45,0,.55,1) (already in tokens).

## Progress log

- 2026-12-11 — #1 Composer DONE (round 2, user-flagged): borderless pill
  (was 1px border darkening to 0.34 alpha on focus), 512px wide aligned to
  the text column (was 540), 48px tall (was 54), inset 16px; removed modeT
  0.8s lag + focus glow (glow only while agent runs); textarea: no height
  transition lag, hidden scrollbar while growing, caret themed, tracking
  -0.01em; placeholder spans absolutely stacked (were in-flow flex = layout
  shift), exit 700ms cycling / 150ms when typing starts, enter 240ms;
  mic/send crossfade 200ms scene ease (mode=wait), send = 36px inverted
  circle with Mark up-arrow. Verified: idle/typing/long-multiline/cleared
  screenshots + computed styles (border transparent rest+focus, outline
  none, morph settles both directions).
- 2026-12-11 — #2 Button DONE: clear = filled tertiary + hairline ring
  (reads as a button), bare variant inside filled containers, inverted
  primary fixed (hasOwnBg branch was forcing dark text onto dark pills —
  Talk/Fixed/Sent/Upgrade rendered black-on-black; computed-style verified
  rgb(18,20,26) bg / rgb(250,250,252) text).
- 2026-12-11 — #1 Composer round 3 (user-flagged): placeholder was 6px above
  pill center. Fixed with exact line box (py-0, auto-grow min 19px, block
  textarea killing the inline-block strut) + items-center span. Measured:
  placeholder delta 0px, typed-text delta 0px vs pill center.
- 2026-12-11 — #3 TopBar DONE (user-directed placement): chat session
  switcher + new-chat (+) moved from beside the tabs to the left cluster
  beside the Home button; all three controls 48px tall (measured:
  home 48x48 @x16, session pill h48 @x72, + 48x48 @x292). Dropdown opens
  downward-left. Workspace/Search/avatar already 48px; tab pill wipes on
  the 200ms scene clock.
- 2026-12-12 — Browser cursor (user-flagged): chat agent no longer clicks via
  code. computerUse click/fill/hover selectors now physically move the real
  cursor (eased path, page.mouse) to the element centre and type with real
  per-character key events; navigate types the URL into the omnibox like a
  person. agentBrowser text/key kinds use real key events (no insertText),
  history uses Alt+Arrow keys. Preview API reports cursorPressedAt; in-chat
  LIVE preview card (LiveBrowserPreview, 700ms polls) shows the agent
  cursor gliding + click pulse during runs, static card keeps final cursor.
  Verified live: omnibox goto example.com, physical click at 422,330 with
  press timestamp, cursor arrow visible in Home mini-preview at 33%/46%.
  Backend restarted on :3100 to serve the new code.
- 2026-12-12 — CUA cursor driver + best-looking cursor (user-flagged):
  agent browser now HEADED on the real display (webdriver=false, real
  Chrome UA verified), driven by server/cursorDriver.ts: CUA daemon
  (Wayland backend env) -> calibrated ydotool absolute (2x HiDPI affine
  measured by grim-diff probes) + wtype typing -> CDP fallback. Window
  origin resolved by grim titlebar-edge scan (CDP screenX is 0 on
  Wayland). computerUse selector actions and agentBrowser clicks/type/
  goto all route through it; cursor positions sync back to previews
  (noteExternalCursor) incl. click-pulse timestamps. Cursor redesigned:
  refined macOS pointer, tip-true positioning, press pop + ping ring,
  600ms scene-curve glide. Verified live: physical click on example.com
  "More information" link navigated to iana.org; grim desktop shots +
  Home mini-preview show the new cursor. Caveat: CUA pixel/token clicks
  are blocked on Niri (capture attestation unproven) — driver falls
  through to calibrated OS input automatically.
- 2026-12-12 — Own verification-proof browser (user goal): agent browser is
  its OWN isolated Chromium (profile ~/.config/mark-agent-browser, Zen
  cookies synced) — never the user's Chrome/Zen windows. Default back to
  INVISIBLE headless (headed only via MARK_AGENT_BROWSER_HEADED=1) with
  stealth set: AutomationControlled blink flag, spoofed desktop UA (no
  HeadlessChrome token), --use-angle=gl-egl real Intel GPU WebGL,
  en-US lang, 1366x768. MEASURED: webdriver=false, real Chrome/155 UA,
  Mesa Intel UHD 620 renderer, 5 plugins; Google Search returns real
  results (no /sorry/) via BOTH stacks (CDP omnibox typing + Playwright
  navigate); physical click navigates example.com -> iana.org. CUA
  driver (Wayland backend) drives OS input when a window exists;
  OS paths are HARD-GATED on positively identifying Mark's own CUA
  window (wtype/ydotool into the focused desktop window was observed
  polluting the user's OpenCode composer during testing — fixed,
  verified clean with before/after grim shots). CUA pixel/token clicks
  remain blocked by Niri capture attestation; driver falls through to
  calibrated ydotool (headed) or CDP (headless) automatically.
- 2026-12-12 — Verification battery (user goal follow-up):
  * CUA config applied via CLI: cursor.motion.style=magnetic,
    timing=fitts, badges=minimal, effects ripple=on magnet=on
    glow=off trail=off (cua-driver config show verified); theme
    cua.default active; daemon auto-starts with Wayland backend env.
  * Turnstile demo (demo.turnstile.workers.dev): PASS — Success! widget
    + token issued with zero interaction (test sitekey).
  * Google Search: PASS both stacks (real results, no /sorry/).
  * reCAPTCHA v2 checkbox: interactive image challenge served
    ("Select all images with stairs") across 3 attempts (challenge /
    expired / challenge) — not a hard block; page+widget operate
    normally, but Google risk-scores this automated session as
    needing human proof. Agent does NOT auto-solve image challenges:
    existing CAPTCHA detection stops cleanly and escalates to user.
  * OS-input paths hard-gated on identifying Mark's own CUA window
    (wtype fallback removed from cuaTypeText) after a test typed into
    the user's OpenCode composer; before/after grim shots verify the
    desktop is now untouched. cursor_click fractions fixed in the
    input route (were treated as pixels).
- 2026-12-12 — Warmed-profile retest + CUA session wiring (reviewer ask):
  * cursorDriver now holds ONE persistent MCP stdio connection to
    cua-driver (sessions are per-connection; CLI-per-call could not
    persist motion). Every cuaCall injects session:'mark'; on connect
    it applies set_agent_cursor_motion(magnetic/fitts, ripple+magnet
    on, glow+trail off). Verified on one connection: get state returns
    magnetic/fitts persisted. Persistent config also set via CLI.
  * Warm session (~3 min): en.wikipedia.org search "Ada Lovelace" +
    article dwell/scroll, HN story click + dwell, google.com search
    typed + Enter + results dwell/scroll — all completed.
  * reCAPTCHA v2 retry on warmed profile: STILL interactive image
    challenge ("Select all images with cars", tokenLen 0). Google
    risk-scores CDP-driven sessions beyond fingerprint/behavior
    warm-up. Not a hard block (widget operates normally); agent does
    not auto-solve image challenges — CAPTCHA detection stops and
    escalates to the user by design. Turnstile + Google Search pass.
  * goto pathname verification tightened (host-only false-passed when
    omnibox typing appended to a SERP search box; now path-aware).
- 2026-12-12 — Headed reCAPTCHA retry + hCaptcha (reviewer ask):
  * Headed mode (MARK_AGENT_BROWSER_HEADED=1): CUA finds the window,
    synthetic mark-session cursor configured over persistent MCP
    (set+get state verified magnetic/fitts on one connection).
    CUA pixel/token clicks remain blocked by Niri capture
    attestation and silently no-op via MCP, so CUA click/type are now
    env-gated opt-ins (MARK_CUA_CLICK/MARK_CUA_TYPE=1); headed input
    uses CDP presses (trusted, human path). ydotool absolute proved
    nonlinear on this compositor (grim-diff calibration refuted) and
    is env-gated (MARK_CURSOR_OS=1) with grim titlebar-width matching.
  * reCAPTCHA v2 headed: checkbox click registers -> interactive
    image challenge ("select all images with cars"), tokenLen 0.
  * hCaptcha demo headed: checkbox click -> interactive challenge
    ("Find all the items powered by electricity"), tokenLen 0.
  * Conclusion: invisible/managed verification passes (Turnstile
    Success!, Google Search results); explicit checkbox challenges
    escalate to interactive proof on every stack (headless/headed,
    CDP/OS/CUA). Agent must not auto-solve: CAPTCHA detection stops
    cleanly and escalates to the user (by design). Default restored
    to invisible stealth headless after the headed test.
- 2026-12-12 — CUA isolated-browser test (reviewer ask): browser_prepare
  (allow_launch, isolated_new) works: launches driver-owned Google Chrome
  (own profile, no user data touched), get_browser_state screenshots via
  CDP tab work. BUT all mutations (browser_navigate/browser_click,
  background AND foreground, trusted route) are REFUSED with
  browser_wrong_target_refused: binding stays "heuristic (title-only)"
  because Niri provides no compositor-attested window geometry
  (surface_identity_unproven) — CUA by design will not act without an
  exact bounds-/cardinality-correlated binding. Conclusion: CUA browser
  tools are unusable on this compositor; Mark's own stealth Chromium
  (9222, isolated profile) remains the browsing stack, CUA driver used
  where it works (config/motion/session, window mgmt, synthetic cursor
  calls). reCAPTCHA v2/hCaptcha checkbox challenges still escalate to
  interactive proof -> agent stops and escalates by design. Leftover CUA
  Chrome processes cleaned up; Mark browser untouched.
- 2026-12-12 — Headed OS-path retry (reviewer ask): with grim width-matched
  origin + MARK_CURSOR_OS=1, the real pointer still lands on the wrong
  window (grim: pointer over Mark app at ~(585,315) after a Chromium-
  targeted move; direct ydotool probes are non-affine on this
  Niri/libinput stack). OS absolute input therefore stays env-gated
  OFF by default; headed clicks use CDP presses (registered on the
  widget: challenge triggered). CUA synthetic cursor does not render
  visibly in grim on Niri. Verdict: reCAPTCHA v2 + hCaptcha checkbox
  challenges escalate to interactive proof on every stack tried
  (headless/headed x CDP/OS/CUA, warmed or not) -> agent detects the
  gate, stops cleanly, escalates to user by design. Default restored
  to invisible stealth headless (webdriver false, Intel GPU, real UA).
- 2026-12-12 — Full human-equivalent warm form session (reviewer ask):
  clicked each demo field by measured rect, typed per-char with pauses
  (Alex/Kumar/email), selected radio, scrolled, ~2.7min dwell with
  mouse-variance wander, then checkbox click. RESULT: still interactive
  image challenge ("Select all squares with motorcycles", tokenLen 0).
  Google risk-scores this CDP-driven session beyond behavior warm-up.
  BLOCKED ON USER (by design): solve the challenge once in Mark's
  Browser & Zen pane (agent browser left open on the demo page) to seed
  trust cookies in the agent profile, then retest automated checkbox
  clicks. Agent must not auto-solve image challenges.
- 2026-12-12 — Chat reliability and tool access (user-reported): fixed
  cross-thread Mark card delivery, card-only replies, browser-local chat
  restoration, and tool-call labels. An isolated production-build browser
  check displayed a saved table and restored the selected conversation after
  reload at 1280×800. Host PTY tests exercised installed commands and revoked
  input; full access remains subject to existing destructive-command and
  permission safeguards. The final build and 132 Vitest tests passed. A live
  model-provider turn and comprehensive sandbox isolation were not verified.
- 2026-12-12 — Memory and Prime Agent integration (user-reported):
  added per-turn memory extraction with source tracking and protection for
  rejected, pinned and user-edited memories; added an explicit Mark memory
  tool and query-relevance filtering. Added a Host-Control-gated Prime Agent
  RPC delegate, not a native port of RLM APIs. Build and all 168 Vitest tests
  passed. Provider and Prime model turns were mocked; no live model call or
  historical bulk backfill was performed. Secret detection remains heuristic.
- 2026-12-12 — Replaced the marketing Sanity set with 29 SVGs from the
  signed-in mark.com/chat DOM in Rune (28 unique path sets + dot ring).
  Checked path data against chat, attachment, card, Projects and Settings
  captures. Used currentColor for the panel sparkle. Mark-only controls
  without a captured equivalent use Hugeicons. Measured 16px glyphs in
  48px top-bar and create-panel buttons; attachment 32px, send 36px.
  Inspected screenshots of top bar, rail, empty/typed composer, menu and
  Settings with light and dark CSS tokens (same wallpaper). Build and 39
  targeted tests passed; full rerun 167/168 (API ECONNRESET); mark.test.ts
  passed 42/42 in isolation. Other card states not visually exercised.
- 2026-12-12 — Chat performance: memoized transcript and immutable message
  rows, reused the time formatter, paused hidden placeholder/status/preview
  updates and shared overlapping screenshot reads. Production Chromium,
  software rendering, 1438×935, live conversation growing from 150 to 153
  rows: median synchronous input + layout 877.2 → 4.6ms (9 characters),
  script time over 5s idle 1866 → 22ms. Scroll median 50 → 33ms in that
  pair; still variable in repeat runs. No effect or tier changes. Inspected
  light/dark screenshots (48px single-line bubbles; 19px textarea); mocked
  SSE confirmed reply updates, typing dots, and simultaneous Home/chat
  previews with one in-flight capture and zero requests while hidden.
  Build and 39 targeted tests passed. Full run 166/168; both API failures
  were connection resets, mark.test.ts passed 42/42 in isolation.
- 2026-12-12 — Full Access workspace: Host Shell only while authorized,
  with session selection scoped to the displayed mode. Verified light/dark
  terminal screenshots using a mocked existing sandbox and new host PTY.
  Verified a real host identity command and read-only workspace listing;
  screenshot routing mocked. Build and 25 targeted tests passed. Full run
  167/168 (Vault connection reset); mark.test.ts passed 42/42 separately.
- Next: #4 HomeRail (after user seeds reCAPTCHA trust).

### 2026-12-12 — Desktop MCP and connected apps (backend only)
- Registered Host Control-gated mark_mcp and verified discovery for Herdr, Rune, DuskBot and Composio. Live Composio inventory: 13 apps, 14 active accounts. Firebase pending. Verified search and session metadata through the registry; no external writes or agent messages tested.
- Build passed. Full suite 166/168 (two connection resets); both passed on targeted rerun with Water setup. Restarted idle Mark services; web and core healthy. No UI change.

### DONE 2026-12-12 — Chat working indicator
- User-directed departure from the Mark dots: a 48×24 px sky-to-violet SVG ribbon in the 44px activity row. The label swaps independently; clicking still opens step details.
- Chromium screenshots inspected at six phases, both themes, idle, reduced motion and low tier. WAAPI: 3200ms cycle, second fold -1100ms, same animation instances and 0px row movement across a narration update. No ribbon animations on low or reduced motion. Build + 20 premium motion tests passed.

### DONE 2026-12-12 — TopBar profile button
- Swapped the multicolor gradient for the shared tinted button and a 21px serif monogram. Measured 48×48px with no background image, #12141a light theme / #f7f8fa dark. Inspected both themes at rest and pressed; click opened /settings. Build and 20 premium motion tests passed.

### DONE 2026-12-12 — Chat activity dots
- Supersedes the ribbon by request. Three 5px monochrome dots form a triangle, turn 180° and settle in a 26×24px SVG. WAAPI: 2000ms; 0px row movement or animation restarts across status updates. Inspected six phases, light/dark, idle, static low and reduced motion. Details dialog opens. Build and 20 premium motion tests passed.

### DONE 2026-12-12 — Four-dot orbit
- Replaced the three-dot turn with continuous rotation and two pairs exchanging tracks. Chromium WAAPI: 1600ms rotation, 1200ms radial exchange, 2400ms depth, 4800ms combined cycle. 26×24px SVG, stable row through narration changes. Inspected six phases, light/dark, idle, reduced motion and low tier (static); click opened activity. Build and 20 premium motion tests passed.

### DONE 2026-12-12 — Model-driven chat and Home actions
- Final post-refinement check: build and all 169 tests across 23 files passed.
- Removed scripted chat dispatch and simulated outcomes. Home prompts now go to active chat; explicit panel tools accept real data or custom TSX. Missing responses surface via SSE outside chat. Verified error toast in Chromium, idle status reset and no synthetic message.
- Isolated TokenHarbor/DeepSeek checks: missing birthday prompted for month/day with zero new panels. With a fictional April 15, the first attempt exhausted tool budget; after adding runtime instructions, one mark_create_home_panel call persisted one dynamic Date-based widget. Live web and Core health OK. Build, 57 targeted and 169 full-suite tests passed before final Python guidance/receipt refinement.

### DONE 2026-12-12 — Proactive Home panels and individual SVG identities
- A tool-free model decision after relevant turns can pin a checklist from outstanding work or a tracker from a stated target. Cap: three active automatic panels, with duplicate and recent dismissal checks. Requested panel creation and edits also accept path-only icon drawings.
- Isolated DeepSeek checks produced a moving checklist with house, reading goal with book, and an explicit birthday tool call with a cake path. Inspected Chromium header screenshots at rest and hover: 16px SVG in 20px slot, dark rgb(247,248,250) / light rgb(18,20,26), including legacy birthday fallback. Build, 10 targeted and 172 full tests passed. Live web and Core health OK.

### DONE 2026-12-12 — TopBar Home scroll backdrop
- Open Home gets a pointer-transparent 8px lite-blur behind its controls, fading over the last 5px. Low tier uses the solid surface token. Chromium screenshots inspected at rest and 80px scroll in dark/light: matched rail widths 420/360/340px, top 0, button bottom 62px, backdrop bottom 67px. Dropdown and collapse passed. Build and 20 premiumMotion tests passed.

### 2026-12-12 — First-message chat naming
- Replaced copied opening text in chat storage and the précis cache with a tool-free configured-model title request. Guarded updates preserve explicit names and emit conversations_updated. Exposed mark_rename_conversation directly to Core.
- Isolated DeepSeek test: received and persisted “Home Screen Birthday Countdown Design”, then verified explicit tool rename to “Birthday Design Notes”. API and Core restarted and healthy.

### 2026-12-12 — Chat message hover actions
- Reproduced opacity 0 with a hovered row on Chromium reporting hover:none. Direct row hover now reveals the toolbar independently of the primary pointer. Sticky 22px inset keeps actions above the mask on long messages.
- Chromium desktop and hybrid input, light and dark: opacity 0→1, WAAPI 100ms fade / 75ms delay, zero bubble shift. Verified pointer transfer, keyboard focus, reply/clear, clipboard payload via stub, and Inspect dialog. Scrolled 2689px bubble retained toolbar at y777 in 935px viewport.

### DONE 2026-12-12 — Scroll to latest glyph
- Reused the 16px Send SVG rotated 180° in the 40px jump button. Verified identical paths, rest/hover screenshots and click-to-bottom in both themes. Build and 20 premiumMotion tests passed.

### DONE 2026-12-12 — Invisible Chat scrollbars
- Hide both scrollbar axes while Chat is active, including Home, nested cards and portal overlays. Chromium light/dark screenshots: 0px gutters, wheel moved the 1656px table by 220px horizontally and the conversation by 360px vertically. All eight scroll containers with the reader open computed hidden bars. Build, 25 targeted and all 174 tests passed.

### DONE 2026-12-12 — Scroll-to-latest arrowhead only
- Replaced the rotated Send glyph (with stem) in the 40px jump button with MarkScrollDownIcon: the same arrowhead arcs, stem omitted, translated so wings sit at y=4 and tip at y=12 in the 16-unit box.
- Chromium light/dark at rest and hover: path bbox [0,4,16,8] centred at (8,8), SVG box centre delta [0,0] vs button, click still reaches bottom, Send button glyph unchanged. Build and 20 premiumMotion tests passed.
- Revision (user-directed): arrowhead dropped 2px — wings y=6, tip y=14 (bbox [0,6,16,8]). Chromium pixel centre moved 58→64 at 3x (+2 CSS px). Build and 20 premiumMotion tests passed.

### DONE 2026-12-12 — Mark full-capture backend audit + slices A–G
- Researched all mark.com launches (Series A, NVIDIA/AT&T, Handoff 2026-08-05 OM2W 97.7, Handoff² 2x, Mark Pro 2026-10-06, iMessage/RCS, Mark Card incl. Pro⁴) and audited 43 features against Mark in docs/mark-full-implementation-audit.md.
- Implemented slices A–G (proactive Action Buttons, paced follow-ups in the 60s scheduler, text channel with honest queued delivery, spending watch, specialty auto-learn + composites wired into handoff.ts, usage metering recorded in bumpCredits, lifecycle archive/unread/feedback/rooms/flags in kv_store) + 4 Core tools (catalog ⇄ python registry asserted by tests).
- Verified: build passes; 99 new slice tests + full suite 273/273; live restart (idle-checked) + endpoint smoke (/api/text/status, /api/spending-watch(+scan), /api/paced-followups, /api/usage/meter, /api/lifecycle/flags, rooms create/revoke) all correct. One parallel-run ECONNRESET flake in mark.test.ts passed on serial rerun.
- Caveats: Mark plan tiers/pricing unchanged (UI built around pro/pro2/pro3; Mark free/pro2/pro3/pro4 table lives in usageMeter); text delivery stays queued until MARK_TEXT_WEBHOOK_URL is set; no live model scan was run against the user's provider during smoke.

### DONE 2026-12-12 — Legacy brand prefix scrub (code, tools, routes, DB, docs)
- Renamed every legacy-branded tool call (29 tools now mark_*), identifiers, 11 files (e.g. server/mark.ts, server/markCapabilities.ts, tools/mark_tools.py, MarkIcons.tsx, MarkReaderOverlay.tsx), the Python toolset, and routes (/api/mark/*) across 67 files; live DB text rows migrated (30 rows).
- Verified: build passes; full suite 272/273 with the known intermittent connection-reset flake passing 43/43 on serial rerun; services restarted healthy, /api/mark/contract serves JSON and the old route falls through to the SPA. Only remaining case-insensitive matches are random base64 substrings inside the sky LUT image and one stored screenshot data URI — encoded bytes, not names, left intact to avoid corrupting images.

### DONE 2026-12-12 — Whole project renamed to Mark + latency pass
- Renamed the entire project and its vendored agent codebase to Mark: code identifiers, mark_* tools, MARK_* env vars, markup routes (/api/mark/*), data/mark.db (live rows migrated, data-URI spans protected), external homes moved to ~/.mark with back-symlinks (upstream gateway/CLI keep working), repo folder now ~/Desktop/Mark, desktop entry Mark.desktop. Zero legacy brand strings remain in repo text (only random base64 substrings inside image data).
- Latency: core reasoning effort max -> high for deepseek-v4.1-flash:free (config verified), direct fallback path now sends reasoning_effort high for deepseek models, Core health probe cached 10s. Main turns already stream through the headless core with the layered life-context prompt (4.2k-char budget).
- Verified: build passes; full suite 273/273; services restarted healthy from the new path (engine reports mark-core). Live probes at high effort: 1.84s / 6.14s / 7.99s / 9.03s cold-first-call (free-tier variance is large; single max-effort baseline probe was 9.41s); full-path chat turn with memory context + tools allowed: 8.18s total. Caveat: the separate upstream agent checkout now living at ~/.mark/mark-agent keeps its original internal module names (that program is your standalone gateway/CLI; renaming its internals would break it) — its directory and all Mark-side references use the new name.

### 2026-12-12 — Fresh upstream headless backend import (staged, pending cutover)
- Cloned NousResearch/hermes-agent @ f0c5acbde9890a2c1bcc544ef94f52c7d72e482d into backend/: upstream frontends (apps/web/ui-tui) and CLI entrypoints removed (console scripts, launchers, __main__ modules, main guards); hermes_cli and tui_gateway retained as runtime library code with evidence in backend/MARK_UPSTREAM.md. Mark transport contract (mark_api.py) and mark_* tool adapters ported; Node/launcher untouched this round.
- Exact-model hardening for deepseek-v4.1-flash:free: high reasoning on the genuine upstream AIAgent path, Ollama /api/show context probe primed away via upstream's own memo cache, and single-attempt bounds (_api_max_retries=1, auto-recovery off, 5xx unmask probe suppressed) so a provider 500 ends after one request. Tool continuations and safety gates unchanged.
- Verified locally only (isolated homes/venvs, synthetic stub provider, no live processes restarted): --check toolsCount=98 with mark toolset present; independent verifier probe 14/14 (plain: 1 provider request, 0 probes, high effort; tool-memory: 2 genuine generations with marker via memory tool; forced 500: 1 request, terminated 0.58s). Warmup is backgrounded with honest ready/warming health (cold first process 12-25s under load; warm-bytecode restart measured 5.8s on staging; parallel tool discovery measured slower and rejected).
- Pending cutover: live Node/launcher repoint to backend/ + backend/.venv awaits verifier sign-off; mark-backend remains live and intact until then.

### 2026-12-12 — Correction: computer-use bridge IPC entrypoint restored; TTFT breakdown
- Restored the `__main__` guard in `backend/computer_use_bridge.py`: `server/computerUse.ts` spawns it directly (`--stdin`, optional `--cdp`) and parses stdout JSON, so removing the guard broke every direct bridge response (Empty output). This is a Mark-owned IPC entrypoint, not upstream CLI. Verified with the provisioned venv: `--check` ok; `--stdin` host payload without `hostControlAllowed` returns the 403 gate JSON and takes no desktop/browser action. The prior entry-surface removal stands for all other files.
- TTFT grounding (probe starts at first health-ok while `ready=false`, bytecode disabled): new backend plain TTFT ~25s in that probe = remaining warmup wait + first turn. Separate local bytecode-on timings: cold-compile ready 23.9s (warmupMs 21.7s), post-ready first-turn TTFT 14.8s; warm-bytecode ready 8.0s (warmupMs 5.6s), post-ready TTFT 3.5s; later turns ~1.9s. Prior backend's 8.2s TTFT deferred imports into the first request with no readiness signal. Deterministic compile savings are real (warmupMs 21.7s -> 5.6s): recommend installer run `compileall` over `backend/` source after `uv sync`; background warmup and all permission gates unchanged.
- Pending: live cutover still awaits verifier sign-off; no live processes restarted this round.

### 2026-12-12 — Correction: PTY bridge ported; MARK_HOME precedence over inherited HERMES_HOME
- Ported `mark-backend/pty_bridge.py` byte-identical to `backend/pty_bridge.py` (self-contained stdlib; no import/path changes needed). It is the Mark-owned JSON-lines PTY IPC spawned by `server/terminalPty.ts` via backendPath (`--cwd/--sandbox/--container/--cols/--rows`); its `__main__` entrypoint is retained IPC like `computer_use_bridge.py`, superseding the earlier not-ported inventory line in `backend/MARK_UPSTREAM.md`.
- Verified without touching user settings: unknown-sandbox validation raises before any spawn; `--help` exits 0; isolated PTY smoke (`/bin/sh`, temp HOME/cwd) round-tripped a marker echo and clean exit event.
- Home precedence fix in `backend/mark_api.py`: an explicitly supplied `MARK_HOME` now always overrides an inherited `HERMES_HOME` (previously setdefault kept the inherited value, which could redirect credentials/settings to a separately installed runtime's home). Verified in isolated envs: conflicting MARK_HOME+HERMES_HOME -> upstream home == MARK_HOME and foreign home untouched; without MARK_HOME an explicit HERMES_HOME is still respected; default remains ~/.mark.
- No Node files edited, no live processes restarted. Ready for runtime test worker.

### 2026-12-12 — Diagnosis: no-host tool catalog restored; first-construction prewarm
- Matched-env comparison (allowTools=true, hostControl=false): old backend advertised 24 definitions including 13 direct mark_* tools; the fresh upstream backend advertised 12 with zero mark_* (registry-only mark toolset is outside upstream's static/plugin default union; the old fork listed those names in its core list). Fixed in backend/mark_api.py by registering the same 13 names as a static `mark-core` toolset and adding them to core membership so deferral cannot hide them. No previously gated toolset was enabled and the no-host disabled list is unchanged; the resulting 25th definition is manage_connections, which was in the old core list and only check-filtered in the old synthetic env.
- First-construction profile (isolated): first AIAgent() 4.78s vs second 0.12s, dominated by get_tool_definitions check probes reloading config. Warmup now precomputes both definition variants (pure computation; no generation traffic, no session writes beyond upstream's auth.lock sentinel). Measured first construction after warmup: 418ms. Verifier probe re-run: 14/14, tool wire tools_count=25, tool-scenario TTFT 0.79s, forced-500 still exactly 1 request.
- No live restart; cutover still pending verifier sign-off.

### 2026-12-12 — Node wiring to backend/ + provisioning and warming-status semantics (staged, pending cutover)
- All Node Python invocations now resolve through `server/backendPath.ts` to repo-local `backend/` + `backend/.venv/bin/python` (explicit `MARK_PYTHON_BIN`/`MARK_BACKEND_DIR` overrides only; no fallback to the legacy installed agent or system python3): Mark Core sidecar, PTY bridge, computer-use bridge, Zen native host, and `scripts/mark-app.sh` (`--check` reports NOT_PROVISIONED until the venv exists). Grep clean: zero `mark-backend`/legacy-venv/`'python3'` runtime refs in `server/ scripts/ tests/`.
- Provisioning (`npm run setup:backend`, uv-only per `backend/MARK_UPSTREAM.md` — pip ignores `[tool.uv]` overrides): `uv sync --locked --no-dev --extra all --python 3.14` produces an independent 302M venv (editable finder → `backend/`, `include-system-site-packages=false`, verified under `env -i`), then source-only `compileall` excluding `.venv` (3,360 `.pyc`; failures exit 1 with compiler diagnostics). Isolated-port cold probe: first health is `200 {ok:true, ready:false, warming:true}`, flipping to `ready:true, warmupMs 9512` (pre-compile probe was still warming after 10s; backend worker measured 21.7s cold → 5.6s cached on staging).
- Node ready semantics: `ok:true` while warming is treated as listening (no duplicate spawn, no failed/slow boot; chat waits server-side in `_wait_for_warmup`), and `ready`/`warming`/`warmupError` are surfaced additively in server + shared `MarkCoreStatus` (covered by a stubbed-fetch test in `tests/coreDeadline.test.ts`). TokenHarbor `deepseek-v4.1-flash:free` foreground turns are Core-alone (no serial direct fallback; failure surfaces via throw/`run_error`), other providers keep theirs; auto-title analysis now starts in `runTurnFollowUps` after first-answer delivery with the turn-start conditional-write snapshot preserved.
- Verified: `npm run build` passes. Full isolated suite (`MARK_CORE_URL=http://127.0.0.1:1 npm test -- --maxWorkers=1 --testTimeout=30000`): BEFORE final backend bridges 264 passed/11 failed/1 skipped → AFTER (`pty_bridge.py` byte-identical port, computer-use `--stdin` guard) 270 passed/6 failed/0 skipped in 168s; all python-gated skips now run (terminalSafety 7/7 incl. host PTY, card capture, conversation rename tool, prime bridge). Deterministic remaining 3 are backend-owned: GUI/TUI Python modules retained (`tools/desktop_ui.py` etc. vs strip assertions), `registry.get_definitions` drops `cronjob_manage`/kanban/mobile/a2a (65 of 120), Node catalog 79 vs 120 registered upstream extras. The other 3 (contract/vault/home ECONNRESET) are the previously documented intermittent flake — all pass targeted serial rerun (3/3). OAuth sole-provider test now verifies `mark_api` identity-payload semantics (`hermes_cli`, no legacy `mark_cli` import).
- No live restart or cutover: live `:3100`/`:3101` untouched throughout (launcher `--check` only); cutover still pending verifier sign-off.
- ECONNRESET flake diagnosed + fixed (test-only, no assertion/timeout weakening): `tests/mark.test.ts` interleaves pooled-undici fetches against its own Express server with blocking `execFileSync` python imports (11-17s). Default server `keepAliveTimeout` (5s) expires pooled sockets while the event loop is frozen, so the next fetch (OAuth→contract, GenZ/Generative→Vault, PTY→Home panels) reuses a stale socket. All three `mark.test.ts` test servers now set `keepAliveTimeout = 0` (fresh connection per request). Evidence: pre-fix file-alone 37p/6f with the ECONNRESET trio grouped; post-fix 41p/2f then 43/43 on repeat, `ECONNRESET` count 0 in both subsequent full suites; route trio passes targeted serial 3/3.
- Catalog cold-import timeout: the exact-catalog assertion test now carries an explicit `30000` timeout (neighboring Generative test pattern is 20000; isolated cold import measured 11.3s, verified 11.767s at default harness timeout, exit 0). Assertion unchanged (78/78 after backend worker's registry alignment).
- Final full suite after both fixes (`MARK_CORE_URL=http://127.0.0.1:1 npm test -- --maxWorkers=1 --testTimeout=30000`, 135s): 275 passed/1 failed/0 skipped, exit 1 — sole failure is backend-owned: GUI removal deleted `tools/set_theme_tool.py` while `backend/agent/onboarding_text.py:18` still imports `ACCENT_SWATCHES` from it (chain: `card_capture_test` → `agent.tool_executor:37` → `agent.onboarding:18` → `onboarding_record:20` → `onboarding_text:18` → `ModuleNotFoundError`). Build exit 0. No production restart/cutover.

### DONE 2026-12-12 — Live cutover to backend/ Hermes core
- Pre-stop gates re-verified live: listeners old Node 3005983 (`node server/index.ts`, cwd repo root) + old Core 3006020 (`~/.mark/mark-agent/venv/bin/python …/mark-backend/mark_api.py`, cwd `mark-backend/`, child of Node); Node-reported terminal sessions `[]` (no interruptable work); orphan host PTY 2989751 and agent Chromium left untouched per instructions (7 Mark bridges likewise untouched; one Mark bridge exited independently in the window).
- Restrictive backup before stop: `data/backups/mark-precutover-20261212-205224.db` via read-only sqlite `.backup` under `umask 077` (dir 700, file 600, 3,944,448 bytes, sha256 `da0bb684…e94ef`, `integrity_check ok` on the copy only; live DB never used by tests).
- Stop/launch: TERM old Core then old Node at 20:52:33 (ports free ~3s, no `pkill`/`fuser`); launch 20:52:36 `setsid … node server/index.ts` with `MARK_PYTHON_BIN=backend/.venv/bin/python` `MARK_BACKEND_DIR=backend` (no browser opening). New Node 3210147 / Core 3210187 (ppid=node, cwd `backend/`, argv `backend/.venv/bin/python …/backend/mark_api.py`). `:3100/api/health` ok during warming; `:3101/health` `ready:true warmupMs 21440` at ~26s wall (isolated compiled probe measured 9.5s — load variance).
- Verified live (read-only GETs, no model calls/chat writes): status `ready:true warming:false`, identity `toolsCount=78` pin `NousResearch/hermes-agent@f0c5acb…`, active provider metadata `custom` / TokenHarbor / `deepseek-v4.1-flash:free` (key values never read/printed), launcher `--check` CORE `ready:true`. `mark-backend/` intact inactive rollback (env-only relaunch documented in AGENTS.md/ARCHITECTURE.md); staged/pending labels removed from AGENTS.md/README.md/ARCHITECTURE.md only after this verification. Caveat: orphan PTY 2989751 remains unmanaged by the new Node (its sessions list is empty). No commits/pushes.

### DONE 2026-12-12 — Latency update deployed (import warmup + draft/analysis queue)
- Backend: pure import warmup precompute in `backend/mark_api.py` (context metadata + high reasoning unchanged). Node: draft saves skip synchronous precis rebuild until settled/failure; per-turn same-provider analyses go through a bounded idle event-driven queue (memory/Home/title preserved).
- Build: `npm run build` exit 0 (run twice, 21.6s/28.1s). Full suite (`MARK_CORE_URL=http://127.0.0.1:1 npm test -- --maxWorkers=1 --testTimeout=30000`): first run 282p/3f timeout-only (Generative/PTY/terminalSafety python-import tests), targeted reruns measured snippets at 17.27s base / 19.359s / 18.492s / 17.581s vs 20s bounds; minimal harness timeout bumps only (Generative+PTY+HomeCRUD 20000→45000, terminalSafety exec 20000→45000 + test 25000→60000, OAuth →60000 after 15.512s isolated + >30s suite exceedance at load avg ~11, memory-toolset →45000 at 19.077s isolated; catalog already 30000). Second run 284p/1f (OAuth suite-timeout), third run **285/285 passed, exit 0**, ECONNRESET count 0, 172s.
- Isolated combined probe (`probe_fullpath.py --actual --label final-latency`, synthetic provider/DB under /tmp, exit 0): **28/28 assertions**; node_ready 1550.8ms, core_ready 13534ms (`warmupMs 9775`); first persisted delta plain1 1378.1ms (final 1504.2ms), warm plain2 222.2ms, tool_memory 601.9ms (final 829.9ms); 4 Core generation requests, exact-model + high reasoning + marker assertions green.
- Rollout (idle-checked): terminal sessions `[]` on the outgoing Node; TERM only confirmed pair 3210147/3210187 at 22:02:10 (ports free ~5s), launch 22:02:15 repo-local Node → new Node 3477440 / Core 3477533 (ppid=node, cwd `backend/`, argv `backend/.venv/bin/python …/backend/mark_api.py`). Live verified read-only: `:3100/api/health` ok, `:3101/health` `ready:true warmupMs 10078` (vs 21440 at cutover launch), status `ready:true`, launcher `--check` CORE ready. Orphan PTY 2989751, Chromium, and Mark bridges untouched (orphan still alive, unmanaged). No model calls/chat writes in verification; no schema change. No commits/pushes.

### 2026-12-12 — Catalog alignment: GUI modules removed, registry surface = documented 78, cronjob_manage restored
- Removed backend/tools/desktop_ui.py, gateway/local_desktop_ui.py, gateway/session_tui_config.py and dependent desktop tool modules; gateway lazy references degrade gracefully (viewer bridge absent, tier reads fall back to config, TUI handlers skipped). Headless imports verified.
- cronjob_manage: upstream check reads HERMES_* markers only while Mark sets MARK_*; the check now accepts both (same explicit-truthy semantics, safety unchanged) and mark_api mirrors MARK_INTERACTIVE to HERMES_INTERACTIVE. Verified present in registry definitions with MARK_INTERACTIVE=1.
- Production registry allowlist: MARK_TOOL_ALLOWLIST (exact server/agent.ts catalog, 78) enforced at tools/schemas.py import via apply_mark_tool_allowlist() in tools/registry.py — all non-catalog registrations (a2a, desktop, onboarding, x_search, xai video, user-plugin tools) deregistered from the live registry in production, not just in tests. Verified registered == catalog (78 == 78, isolated and real-home snippet); advertised definitions unchanged (no-host 25 / host 32).
- Targeted vitest (in-memory): GUI-stripping and Generative-UI tests pass; catalog test exceeds its default 5s timeout in isolated runs (exact snippet measured 11.3s import under real HOME, result equal) — Node worker to add the neighboring tests' explicit 20000ms timeout. No live restart; cutover pending that test-infra tweak + verifier sign-off.

### 2026-12-12 — Full suite green on the staged backend (276/276)
- Fixed the last deterministic failure: ACCENT_SWATCHES (pure constant) moved into agent/onboarding_text.py from the removed desktop set_theme tool, whose GUI registration stays removed; the dangling lazy set_theme inline-executor entry was removed. AST scan found no other top-level imports of removed modules on headless paths (remaining lazy refs are unreachable GUI-only calls).
- Verified with exact exit evidence: full-path wire probe 28/28; tests/cardDelivery.test.tsx 5/5; npm run build exit 0; MARK_CORE_URL=http://127.0.0.1:1 npm test -- --maxWorkers=1 --testTimeout=30000 -> 31 files, 276/276 passed, exit 0. No live restart; app deployment/cutover is delegated after this green run.

### DONE 2026-12-12 — Everyday UI polish: Home, chat and Settings
- Reviewed the primary flow and supporting surfaces with three Muse Ember 1.1 Free (max) reviewers. Reproduced issues in isolated Chromium on the production build with synthetic bootstrap, SSE, weather and Home fixtures. Before/after comparisons: `/home/anvaya/.local/share/opencode/files/docs/mark-polish-2026-12-12/`. Local screenshots and scripts: `/tmp/opencode/mark-polish-1212/`.
- Home: transparent 340/360/420px rail, flat 24px panels (0px border, no backdrop), quiet dismiss/refresh glyphs, weather hierarchy and verbatim suggestion text. Corrected “marketing” gaining a spurious “me the”; support task-level working/done wording. Scrolled controls keep the 8px blur (none on low). The editor opens via React state instead of a delayed simulated click.
- At 900px the old 340px rail covered 146px of chat. The column now starts at x364; at 1440px it is 512px wide at x674. Below 768px the drawer starts closed; outside click, Escape and panel creation tested at 390px. No hidden transcript interaction while open. WAAPI recorded identical 200ms linear() translation, padding-left and tab-left transitions; rail/column centers tracked to within 1px on sampled frames. No scene slides on reduced motion or low. Wall-clock frame delivery in software-rendered Chromium varies under load.
- Messages: 424px max (was 323px on desktop), 254px at 360px with Reply/Copy. Measured 15/19px type, 14.5/16px padding, 24px radius. Hover/focus opacity 0→1 with 0px movement; clipboard stub, Reply, Inspect, sticky actions on a 1587px message checked. Five snapshot tables mounted without WAAPI entrances; newly added card retained its 400ms reveal and 500ms message fade.
- Settings hub: identity first, 28px name, serif plan label, accurate usage bar, groups with 20px side insets. Width 620→548px and all 11 rows 67–68→56px at 1440px and 390px; long labels can wrap at 320px. Close 40→48px. Profile, Plans, Theme and return to Chat exercised in both themes. Other Settings sections and the remaining checklist still need their own passes.
- Navigation: active tab pill now remeasures after a font/size change. Previously a 71px pill covered a 51px button at phone width after desktop resize. At 320–1440px sampled widths, the 48px tab group retained ≤0.34px width error through Chat → Projects → resize → Chat; at 320px the workspace button cleared the tab group by 13px. Checked the session menu, 1024px empty Home, and the 320px low-tier hub.
- Checks: `npm run build` and premiumMotion (20/20) passed. Initial full run: 283 passed, two Python-backed tests exceeded the 5s default. `MARK_CORE_URL=http://127.0.0.1:1 npm test -- --maxWorkers=1 --testTimeout=30000` passed 285/285 in 33 files. Visual checks used local Chromium fixtures with remote fonts blocked; not a real-device or live-provider test.

### DONE 2026-12-12 — Approved dark Mark icon
- Replaced the inline crescent with `/icons/mark.svg` (#14161E tile, #F7F8FA bars) and rendered the 256px PNG from that SVG. Installed both in the user hicolor theme for `Mark.desktop` and refreshed the caches.
- Build and launcher health checks passed. The live /chat favicon returned HTTP 200 image/svg+xml and matched the approved SVG byte-for-byte. Verified desktop icon lookup at 16/32/48/256px and inspected the rendered sizes.

### DONE 2026-12-12 — Long tasks in Chat
- Explicit composer mode with the existing 48px pill target. The task status shows tool receipts, supports cooperative Stop, and asks for confirmation before forming a fresh attempt from an interrupted checkpoint. It uses the conversation's project after restart or refresh. A lost Core connection keeps the conversation claimed until the previous run's end is confirmed; uncertain external effects are verified before repetition.
- Core budget: 2 hours/128 iterations per task, with a 12-second heartbeat and 60-second transport idle window. Ordinary chat keeps its 95-second Core transport budget and 8-iteration cap. The configured TokenHarbor DeepSeek model still uses high reasoning.
- An isolated real Node + Hermes run passed 41/41 checks in 90.3s: quick chat, temp-project PTY write, isolated Chromium against localhost, fake stdio DuskBot, stop/resume and restart/resume without scratch-tool replay. A separate real HTTP Core run used a local provider stub, produced 10 distinct memory tool cycles and 11 streaming provider calls at high reasoning, and completed in 6.8s after ready. The two-hour boundary was tested with simulated time; no multi-hour live-provider run.
- In-memory suite: 328/328; release build passed; final focused task, motion and explicit-memory tests: 55/55 (including the two-hour wall boundary with fake timers). Python task and card suites: 15/15. Integrated report: `/tmp/opencode/mark-long-task/integration/runs/run-1797095037/report.json`.
- Production bundle verified with isolated Chromium fixtures in dark desktop (1440px) and light phone (390px). Composer remained 48px high and held its width (512px/358px) and x-position (674px/16px) at rest and during a task. WAAPI recorded the status card's 200ms opacity-only fade on the shared scene curve. Verified rejected-send draft retention, active-task draft protection, stop/recheck, explicit resume confirmation, SSE completion, and state after reload. Screenshots: `/tmp/opencode/mark-long-task/ui-*.png`.
- Deployed after an idle check and an integrity-checked backup (`data/backups/mark-pre-long-tasks-20261212-224840.db`). Node 3599711 and its repo-local Core child 3599763 passed the launcher health check; Core reported ready with all 78 tools and the same upstream pin. Verified the task GET and live bundle, and confirmed the custom DeepSeek model is still selected. No live model requests.

### DONE 2026-12-13 — Three hidden composer illustrations
- Standalone `/pspsps`, `/wish` and `/fly` play local SVG scenes. Typing exactly `11:11` previews the stars and leaves the text editable. Escape, editing and conversation changes dismiss the artwork.
- Isolated Chromium on the production build: the composer stayed 512×48 at 1440px and 358×48 at 390px. WAAPI measured a 4200ms visit, 2400ms shooting stars (650ms stagger) and a 3600ms plane and trail. Low tier and reduced motion had zero illustration animations. Inspected light/dark, full transcript and queued composer screenshots (`mark-surprises-2026-12-13`).
- Enter and Send generated zero message requests for the secrets. A pending reply, attachment and task mode survived all three, then reached the next ordinary message together. Active task draft protection and the six-item slash menu passed. Fixture APIs only. Build and premiumMotion (20/20) passed; in-memory suite passed 329/329 in 36 files (one worker, 30s timeout).

### DONE 2026-12-13 — Backend and frontend integration pass
- Conversation SSE and fallback reads reconcile messages, visible activity and task status together. Startup retries failed reads. Late send acknowledgements and compose state stay scoped; Home actions follow the selected chat and recover on failure. Conflicting voice/choice sends return 409 before mutation. Parallel turns charge the latest billing state.
- Core supervision coalesces starts, handles child startup failures and respects external endpoints. The stream reader accepts a final record without LF and does not repeat an accepted bodyless request. Settings distinguishes warmup from readiness and uses reported tool counts. Structured API errors reach the UI.
- Daily/weekly local times and anchored minute intervals replace fixed 24-hour delays. Startup repairs recognized older schedules. Scheduler and paced follow-up writes preserve concurrent pauses, cancellations and additions. A silent check updates history without a message. Verified 07:35 through Settings → SQLite, plus daily and weekly seed repair via the production entry point.
- Scoped chat actions, atomic Mark Card debit/receipt, paid retry deduplication, invalid amount and limit checks, and full-thread JSON export without connection settings. Verified a $7.25 local authorization and retry produced one debit; injected SQLite failure rolled back the ledger and balance.
- Build passed. Focused 80/80; in-memory Vitest 346/346 across 37 files (one worker, 30s timeout); Python 23/23. Isolated unmodified Python Core self-check: ready, 78 tools, 8577ms warmup. Three concurrent supervisor calls reached the same listening Core in 3794ms.
- Inspected Chromium production-bundle screenshots at 1440×900 dark and 390×900 light/low/reduced motion: composer 512×48 and 358×48 through task reload. Exercised delayed acknowledgement after chat switch, bootstrap 503 recovery, lost-stream polling, stop/resume, project chat (desktop), silent schedule, order authorization, export and engine badge states. Evidence: `mark-backend-2026-12-13/{task-evidence,dark-final,light-final}.jpg`. Browser runs used isolated SQLite, Node and the Python HTTP handler with a fake model; engine badge responses were fixtures. No live database, provider, external payment or production deployment.

### DONE 2026-12-13 — Mark Browser (Gecko)
- Default workspace and Python mark_browser_control now use the same isolated headless Firefox profile. Added tab controls, exact targeting, stale ID rejection, live preview, selector and keyboard input, and per-tab manual verification handoff. Legacy Chromium remains opt-in. A blocked durable task is interrupted with a retained draft; browser release and task resume are explicit.
- Production build passed; in-memory Vitest 372/372 (39 files), focused final checks 91/91, Python 24/24. Inspected 1440×900 dark and 390×900 light runs against a local synthetic site with real Firefox, Python tool and Node API. Verified new/close, stale target rejection, form fill, ARIA, gate detection, refusal before clearance, manual click mapping and explicit release. The 1366×860 viewport scaled to 541.23×340.73 and 296×186.34 during handoff. Screenshots: mark-browser-2026-12-13/browser.jpg.
- Restarted idle local Mark services. Core ready and browser connected in mark-firefox mode, with one tab. Desktop shell remains Chromium. No external verification or live model used.

### DONE 2026-12-13 — Split-tile Chat working indicator
- Replaced the four-dot orbit with two monochrome stepped shapes that slide in opposite directions. The 26×24px glyph stays in the 44px activity row; step text updates independently and still opens the activity details.
- Chromium measured a 2800ms transform-only loop, 3.5px maximum horizontal travel and 1.75px lift per half. Across narration changes the animation instances and glyph position held, including with an ellipsized label at 320px. The composer stayed 48px high. The indicator used a 200ms opacity transition and had no looping animations on low tier or reduced motion.
- Inspected idle, active, step details and completion on the production bundle with fixture events: 1440px dark desktop, 390px light phone and 320px low tier. Screenshots: `/tmp/opencode/mark-work-animation/`. Production build and 20 premium motion tests passed; the live Chat stylesheet serves the new loop.
- Full in-memory suite: 490 passed; four assertions in the concurrently edited `/cua` composer suite failed in that run. The current `/cua` and premium motion suites passed together (35/35) on rerun.

### DONE 2026-12-13 — Scoped /cua computer control (final verification)
- Production build passed. Full Vitest 557/557 across 44 files; isolated full Python discovery 266/266.
- Isolated production-bundle tours on actual desktop (1440px) and phone (390px): direct /cua submission with one Enter; with permission off the draft survived the Settings round-trip and resend; Emergency Stop latched immediately mid-task; ordinary chat/host paths did not inherit /cua scope. Harness was a fake OS bridge with the real Node/Python handler and a fake model — no live provider, no real desktop input or capture.
- Composer measured 512x48 at 1440px and 358x48 at 390px during the tours. Screens: mark-cua-2026-12-13/desktop-montage.png and mark-cua-2026-12-13/phone-montage.png.
- Real offscreen managed PyQt6 scratch editor verified end-to-end (stub model → Core tool → Node scoped token → private stdin): Unicode text + Return landed in the owned buffer, snapshot readback matched, and cleanup removed the child. No global keystrokes or native clicks were used.
- Caveats: macOS and Windows adapters are mock-tested only (no hardware verification). On Niri there is no pixel attestation, so native pixel input to external windows is not verified/claimed there; scratch-editor typing over stdin does not depend on it. No real desktop input or screen capture was performed in this verification.

### DONE 2026-12-13 — Chat send and reply motion
- Both actions share a fixed 36px mic/send slot, crossfading in 200ms. The phone textarea no longer loses 4px when the icon changes, and the 700ms send sweep is gone. The composer stayed 48px high at 320, 390 and 1440px.
- WAAPI recorded one opacity-only entrance per new message (400ms user, 500ms reply) and none for loaded history or later streaming updates. The working row leaves layout as the reply arrives, with up to 120ms to bridge separately delivered events. A two-frame handoff that previously dipped 16px now advanced 4px with no overshoot.
- A single size-driven scroll follows streaming text and releases when the user scrolls up; new text caused 0px of movement while reading history. Verified Scroll to latest, search reveal, project chat and a live change to reduced motion. Reduced-motion and low-tier runs had no bubble fades or animated scrolling.
- Production build, 557 in-memory tests and 72 final focused tests passed. Inspected Chromium screenshots with fixture chat events in dark desktop, light phone and static modes: `/tmp/opencode/mark-message-motion/`. Confirmed the new bundle at the live Chat URL.

### DONE 2026-12-13 — Natural direct /cua requests; browser cursor 22→15px
- Natural direct desktop requests now match shared/cuaIntent.ts and are sent unchanged in task mode without the /cua prefix, through the existing gates; how-to questions stay ordinary chat. Status action list includes open_editor when a managed editor is available.
- Isolated desktop + phone QA with mock model and fake driver passed: gated-off draft retention and immediate Emergency Stop latch verified. No real desktop input/capture.
- Browser cursor reduced 22→15px across Home, workspace and chat in desktop light/dark and phone 390: no frame change; tip delta including press ≤0.01 CSS px at DPR1 fixture. Evidence: mark-cua-2026-12-13/cursor-evidence.md.
- Production build passed; full Vitest 687/687 (46 files) passed; live /api/cua/status confirmed open_editor.

### DONE 2026-12-13 — Four backdrops and a denser Live Sky at Night
- Settings → Theme offers Mountain (light), Twilight Horizon, Live Sky and Live Sky at Night (dark). Legacy Alpine selections resolve to Mountain and retired space selections to Twilight Horizon. Both live skies share weather controls; the solar slider applies only to Live Sky.
- Night uses a 192×192 NASA SVS waxing-gibbous render behind the clouds. The moon is 30–56 CSS px across, and the fine and bright star layers use 25 and 62 CSS px spacing. The static fallback includes the same moon and a denser field of stars.
- Inspected Chromium captures at 1440×900 and 390×900, including the no-WebGL fallback. Backdrop tiles measured 289×67 px in two columns and 324×67 px in one. Fixture weather drove visible cloud movement with zero WebGL errors. Confirmed the 20fps cap at 1× on Low power, keyboard solar changes and reset, and backdrop persistence across reloads. Evidence: `/tmp/opencode/mark-theme-night/`.
- Production build and all 687 in-memory Vitest tests passed. An isolated HTTP check verified legacy migration and the Night preference through bootstrap. The running app served the built theme and matching wallpaper assets.

### DONE 2026-12-13 — Bouncing split-tile Chat indicator
- The two original stepped shapes squash, hop in opposite directions, rebound, and settle. The pair rocks in time with a 2200ms transform-only loop; the second half trails by 120ms. The first hop travels 4px sideways and 3.2px outward with 14° of tilt; the landing squashes the tile to 78% height.
- Chromium sampled both paths every 10ms: the shapes stayed inside their 26×24px SVG, the 44px activity row and 48px composer held their position, and narration updates kept the same animation instances. Low power and reduced motion showed the original still pose.
- Inspected dark desktop, light phone, 320px Low power, reduced motion, and embedded project chat with fixture events, including the activity dialog and reply handoff. Evidence: `/tmp/opencode/mark-work-bounce/`. Production build, 20 focused motion tests, and all 687 in-memory tests passed. The running app served the updated stylesheet.

### DONE 2026-12-13 — Local Spotify desktop connection
- Linux MPRIS in server/spotify.ts: org.mpris.MediaPlayer2.spotify via busctl/gdbus with fixed argv (execFile, timeout). Routes /api/spotify/status|connect|disconnect plus the spotify branch of /api/connectors/:id/toggle sit behind the loopback same-origin sensitive-write guard; the explicit opt-in persists in SQLite KV, toggleConnector no longer offers a bypass, and user-facing errors are sanitized generics (raw bus details server-log only).
- Settings → Connected Accounts Spotify row in SettingsView.tsx: focus/visibility status refresh, race sequence guard, dark/light token colors; no generic-connector fake toggle behind it.
- Composer-only local chat shortcuts in server/agent.ts (fromComposer: true): whole-message direct requests map to play/pause/next/previous/now_playing and return the helper's exact message with no model or CUA call; generic, scheduled, how-to and ordinary chat fall through unchanged.
- Verification: npm run build exit 0. Clean full Vitest 797/797 across 48 files — after one earlier loaded-run transient flake at tests/terminalExec.test.ts:226 that passed 8/8 focused and again in the clean rerun. Isolated Python unittest 266/266.
- Isolated production QA (desktop-dark 1440x900, desktop-light 1440x900, phone 390x844) with fake Core and bus_stub.py: Settings offline/focus-refresh/connect/disconnect/error banner, row 620x105 with no layout shift; Chat disconnected/connected shortcuts plus generic negatives. Montages preserved under /home/anvaya/.local/share/opencode/files/docs/mark-spotify-2026-12-13/.
- Live production restart verified: /api/health, /api/cua/status (open_editor present), GET /api/spotify/status 200 with available:false, connected:true.
- Caveats: mocked bus only (bus_stub.py / test exec hook) — no live playback or track-metadata read against a running Spotify client. Linux MPRIS desktop app only: no macOS/Windows MPRIS, no Spotify Web API/OAuth, no playlists.

### DONE 2026-12-13 — /cua browser tasks route to the browser surface
- Root cause of the Firecrawl/Zen blocker: the implicit classifier already vetoes browser/Zen/URL tasks, but the explicit `/cua` prefix bypassed that veto and trapped them in the scoped desktop route — no pointer on Niri/Wayland, managed-editor-only attestation, editing keys only — so the run could neither focus Zen nor click "Sign in with Google".
- Fix: `isBrowserTaskRequest` in `shared/cuaIntent.ts` (domain/URL or open/sign-in within a named browser, with the editor / screenshot-of-my-desktop exceptions); `parseCuaTask`/`evaluateCuaGate` in `server/cuaSession.ts` pass such tasks to the ordinary task surface with no CUA token, and `ChatView` sends them as a normal durable task without the Host Control gate. Desktop `/cua` tasks, gates, and safety boundaries are unchanged.
- Verification: production build passed; targeted cuaIntent/cuaSession/cuaComposer 191/191; full in-memory Vitest 801/801 (48 files). Isolated Chromium tour on the built bundle with Host Control off: the exact wording "/cua open firecrawl.dev in the zen browser and sign in via google" sent as a task with no CUA panel and no /api/cua/action call, while "/cua open an editor and type a packing list" stayed blocked with the draft kept. Screenshots: `/tmp/opencode/mark-cua-browser-route/`.
- Caveats: no live Zen window was driven and no sign-in was attempted. The Zen bridge still reports disconnected (extension not loaded in the Zen profile), so the Zen engine needs the one-time Load Temporary Add-on step in Settings → Browser & Zen; Google credentials/2FA/CAPTCHA remain user-handled by design.

### DONE 2026-12-13 — /learn workflow teaching (text & Show it)
- Intent/commands: shared/learnIntent.ts + shared/types.ts (/learn parsing and natural named-workflow execution matching; conservative vetoes, how-to stays ordinary chat).
- Recorder: server/learnRecorder.ts — isolated Mark Browser Show-it semantic DOM/fallback recording with session/main-frame/primary-tab isolation, 250-step and 25 evt/s caps, password/PIN/OTP/card/URL scrubbing, mandatory terminal pause on fill_secret and verification challenges, Emergency Stop/AbortSignal protocol-level cancellation and origin-consistency checks on replay.
- Engine: server/workflows.ts + server/db.ts + server/taskRuns.ts + server/agent.ts + server/index.ts — learned_workflows SQLite store, weighted BM25 ranking, deterministic resolution with ambiguity clarification, hybrid browser-replay → task-mode agent handoff (fromComposer context gate, forceNoHostControl: true, no CUA token), sensitiveWriteAllowed on writes/execution/resume.
- UI: src/components/LearnPanel.tsx + AgentBrowserView.tsx + ChatView.tsx + App.tsx + ProjectsView.tsx — library search, Teach by text, Show-it browser launch with recording bar, active-recording resume banner, step review/edit/delete, and natural execution.
- Verification: npx tsc --noEmit exit 0; npm run build exit 0; full Vitest 1002/1002 across 52 files (learnIntent 91, learnRecorder 39, workflows 37, learnComposer 34, etc.); isolated Python discovery 266/266.
- Isolated production QA (desktop-dark 1440x900, desktop-light 1440x900, phone 390x844 — panel x16→374/390, zero overflow): bare /learn, Teach by text, Show-it recording + banner/resume + password redaction, semantic replay → Core handoff, terminal fill_secret pause (0 Core calls), ambiguous clarification, Edit/Delete, and ordinary how-to negative. Montages preserved under /home/anvaya/.local/share/opencode/files/docs/mark-learn-2026-12-13/.
- Caveats: Show-it recording is scoped to isolated Mark Browser (no passive OS-wide desktop recording; desktop workflows use text/CUA). Local production restart on :3100 was intentionally skipped — 1 managed terminal session and 1 non-blank agent tab were active; restart Mark when idle to serve /learn live.

### DONE 2026-12-13 — Web-first steering, challenge settling & explicit Zen cookie sync
- Steering: server/agent.ts Web search & browser section prefers web_search/web_extract before mark_browser_control and forbids search-engine scraping for lookups; the browser is reserved for interactive/authenticated tasks.
- Settling/retry: server/markBrowserActions.ts + server/browserChallenge.ts — post-navigation load settle wait up to 2.5s, ≤2 transient Execution context was destroyed retries, long-prose false-positive refinement while every real robot/CAPTCHA/widget check stays strictly enforced.
- Zen sync: server/markBrowser.ts + server/agentBrowser.ts + server/computerUse.ts + server/index.ts + src/components/SettingsView.tsx + src/components/AgentBrowserView.tsx — explicit user-triggered sync-zen-session-btn → POST /api/zen-bridge/sync-session → syncCookiesToMarkBrowser into isolated Gecko; sensitiveWriteAllowed-gated /api/zen-bridge/{sync-session,action}; launchIfNeeded: true only on that explicit path; real zenSyncedCookies count reported.
- Verification: npx tsc --noEmit exit 0; npm run build exit 0; full Vitest 1024/1024 across 53 files; isolated Python discovery 266/266.
- Caveats: real CAPTCHA/robot verification challenges are NEVER auto-solved or bypassed (human pause & manual resume preserved by design); Zen cookie sync was verified with unit/route mocks rather than a live connected Zen Browser instance.

### DONE 2026-12-13 — Mark sovereign web search (web.backend: mark)
- Implementation: backend/plugins/web/mark_search/ (plugin.yaml, provider.py, search_engine.py, html_markdown.py) — parallel multi-engine fusion (Bing RSS, Wikipedia, Hacker News Algolia, GitHub, arXiv Atom, StackExchange, plus the healthy keyless MCP ring exa/parallel/firecrawl/keenable when enabled) with 180s circuit breakers, URL canonicalization/dedup, weighted RRF + BM25-like coverage/title/phrase/authority reranking, site:/filetype:/intitle:/-term/"exact phrase" operators, and include_content top-3 Markdown enrichment. Sovereign extraction: SSRF-safe pinned client per hop, streaming caps (HTML 5MB/PDF 15MB/search 2MB), 45s overall deadline incl. the YouTube worker-thread budget, defusedxml-only XML, depth-capped HTML→GFM with JSON-LD fallback and boilerplate stripping, domain adapters (GitHub/Wikipedia/arXiv/HN/Reddit/YouTube/PDF via firecrawl-anydoc), keyless fallback on 403/429/503/thin shells with keyless_fallback:false authoritative/fail-closed. Resolution in web_search_registry.py keeps explicit configured backends and eligible paid keys ahead of the mark default; live ~/.mark/config.yaml sets web.backend/search_backend/extract_backend: mark (backup ~/.mark/config.yaml.bak-mark-web-search), zero API keys required. Skill at backend/skills/web/mark-web-search/SKILL.md (+ installed ~/.mark copy).
- Verification: npx tsc --noEmit clean (prior runs); npm run build exit 0. Python: targeted mark_web_search_test 61 tests OK; full isolated discovery 327 tests OK (266 prior + sovereign suite). Full Vitest 1024/1024 across 53 files (build-markweb.log/test-markweb.log) — note that full Vitest ran BEFORE the final YouTube-deadline-only Python change; the full Python discovery above ran after it.
- Live isolated benchmark (temp home, web.*: mark, :memory:): Python 3.14 search 4.04s/5 hits; firecrawl + include_content 3.58s top-3 content; site:arxiv.org 4.65s 3/3; extract example.com/Wikipedia/GitHub 1.68s 3/3 clean Markdown (Wikipedia 8819 chars, GitHub 15290 chars). Real ~/.mark/config.yaml + backup verified; data/mark.db untouched.
- Security re-audit: all 9 findings + YouTube deadline residual closed.

### DONE 2026-12-14 — 'mark' web provider registration fix (stale-process strict-selection error)
- Root cause: the live Core process started 2026-12-13 11:54 predated the web-mark plugin (created 16:15 that day); plugin discovery is cached once per process (_ensure_plugins_discovered(force=False) early-return), so the running process never registered mark while ~/.mark/config.yaml selected it → strict-selection errors in ~/.mark/logs/agent.log (2026-12-14 16:58). No live rescan endpoint exists in mark_api (fixed HTTP whitelist; the dashboard rescan route is a different app and doesn't register agent plugins).
- Fix: self-healing _ensure_mark_web_provider_registered() in backend/tools/web_tools.py (direct registration fallback if discovery misses mark; idempotent, respects plugins.disabled: web-mark, fail-safe) + disabled-plugin diagnostic matching for mark in backend/agent/web_search_registry.py.
- Verification: fresh process under live env registers web-mark cleanly (zero load warnings); targeted Python 65/65, full isolated discovery 331/331.
- Live activation (user-authorized restart 2026-12-14 18:04): Node 200047→941658, Python 200105→941697; health/Core/CUA/Spotify/workflows/learn endpoints OK; orphan old Python exited on its own (gone from ps).
- Live proof (single direct Core call, provider:"custom:tokenharbor", model:"deepseek-v4.1-flash:free"): HTTP 200 in 9.33s, reply Python Release Python 3.14.0 | Python.org — https://python.org/downloads/release/python-3140; log 2026-12-14 18:09:40 Web search via mark: 'Python 3.14 release date' (limit: 5), tool completed 4.14s/18384 chars; zero Failed to load plugin 'web-mark' and zero strict-selection errors since restart.
- Failed attempts, honestly: a no-model-field call defaulted to the disabled Antigravity/Gemini route (502 ToS-disabled, timed out pre-tool), and provider:"custom" alone resolved empty (502) — neither was a mark failure.

### DONE 2026-12-14 — Autonomy foundation (Dream v2 + goals/inbox/sensors/tiers + notifications & sound)
- Orchestration: 15 parallel sub-agents (Muse Ember 1.1 Free, max effort), one new module + test file each, shared files untouched; central integration in `server/autonomyStores.ts` by the orchestrator, notification+sound feature wired last. See `docs/mark-autonomy-audit.md` for the gap analysis this implements and `ARCHITECTURE.md` §15 for the system description.
- Added: Dream v2 (nightly/idle/catch-up due-decision, all-chat evidence snapshot, one validated tool-free plan pass applying pending memories, ≤3-cap data panels, paced follow-ups, deliver-once "While you were away" briefing into the next composer turn, backup-before-dream, dream_runs log, usage charging); goals/open-loops store with presentation-derived loops; unified proactivity inbox (priority, dedupe, snooze); sensor rule/quiet-hours evaluator fed by recent mail on the tick; panel-refresh specs with backoff (Hacker News template rebuild phase 1); autonomy tiers with safety floor + background budget gate on the tick; scheduler staleness TTLs; SQLite backup manager (retention 7); notifications store + frontend WebAudio completion chime and opt-in browser Notifications (Settings → Memory → Dream & Notifications); hybrid BM25+vector ranker library (no embedder configured yet — production ranking unchanged).
- Fixed: `mark_phone_call` fabricated ringing/active calls when the Node API was unreachable — now honest `ok:false, delivery:'queued'`. A circular-import TDZ introduced by the first integration draft (`taskRuns` ↔ integration layer) was found by the wiring test and fixed by extracting the leaf `server/autonomyKv.ts` store and querying `task_runs` directly.
- Verification: `npx tsc --noEmit` clean; `npm run build` exit 0; full Vitest 1270/1270 across 68 files (250 new tests across the 15 slices + wiring test; the legacy Dream integration test timeout raised 20s→120s because the manual endpoint now races a real model decide at 20s); isolated Python unittest discovery 335/335 (incl. 4 new phone-honesty tests).
- Isolated UI QA (temp profile, ephemeral :memory: server on :3199, live :3100 untouched): desktop dark, forced-light, and mobile 390x844 screenshots; Settings → Memory shows the Dream & Notifications panel (Dream/Sound on, Browser off, Run Dream Now, last-run line) with zero console errors. Evidence: `/home/anvaya/.local/share/opencode/files/docs/mark-autonomy-2026-12-14/`.
- Caveats: live server on :3100/:3101 was left running untouched — restart Mark when idle to use this live. Panel refresh covers Hacker News template panels only and no specs are auto-seeded; sensors are fed by local mail only in phase 1 (calendar/file/git snapshot-ready, unfed); no embedding model is configured, so semantic retrieval is library-ready but inactive; the two-memory split brain (Mark vs Hermes) and two-scheduler split remain documented debt for a later consolidation phase.


### DONE 2026-12-15 — 45-agent polish sprint central integration + vibe wiring
- Vibe: server/vibeHook.ts registered at boot (cached 10-min fingerprint, <=1600-char fragment, opt-out via AutonomySettings.vibeEnabled default true), Settings -> Memory -> Dream & Notifications "Vibe matching" Switch with explanatory copy; vibeWiring/vibeProfile/memoryVibe suites 68/68 (terse chats -> brief/direct fragment, empty -> '', opt-out -> '', secret-shaped memory never in fragment, hook registered once).
- Central fixes (orchestrator): Zen sensitive-write gates verified already present on extension-reply/install-manifest/open-debugging; CustomProviderError kind/status/retryable surfaced on POST /api/custom-provider/test; order-pay nested-transaction 500 fixed via withTransaction (concurrent dedupe verified 200/200, single ledger debit); settingsPolish assertion updated for widened autonomy-settings API. Checklist items 5-11 ticked above (targeted suites + QA tour); item 12 stays unticked — recorder timing audit not re-run this sprint.
- Verification: npm run build exit 0; full Vitest 2221/2261 (32 failures were stale .swarm-worktrees copies collected by the runner — removed Dec-15 and no longer collected; of the 8 main-tree failures: order-pay + PTY policy fixed, five pass standalone as load timeouts, premiumMotion Zen-card assertion pre-existing in snapshot); Python discovery 419 OK; stressMessages standalone 19/19; isolated QA harness ok=true, 0 console errors, desktop-dark/light + mobile screenshots in /home/anvaya/.local/share/opencode/files/docs/mark-qa-2026-12-15/.
- Caveats: live :3100/:3101 were not restarted for verification (harness is ephemeral :memory:); backend changes in this entry (pay transaction, provider-test errors, vibe hook enrolment) take effect on next idle restart of Mark. Embedder still unconfigured (BM25-only ranking unchanged); phone remains honest-queued (no PSTN dialler); two-memory split remains documented debt.
### DONE 2026-12-15 — System notifications (Rune-style) + chat/message management
- Notifications: server/systemNotify.ts plays Rune's bundled sounds (copied to public/sounds/: staplebops-01 done, staplebops-02 approval, nope-03 failed) via paplay/pw-play/aplay/canberra fallthrough and posts desktop notifications (notify-send on Linux, osascript on macOS). Wired as the onNewRecord hook on the shared notificationStore (server/autonomyKv.ts), so agent replies, tasks, dream, schedule and approvals all fire it; coalesced pushes do not. Prefs {sound, system, browser} persist in kv notifyPrefsV1 via GET/PUT /api/notifications/prefs + POST /api/notifications/test; inert under VITEST/:memory:. Frontend src/lib/notify.ts gained the system pref (default on): frontend chime/browser Notification stay quiet when the server path handles it (no doubles); Settings got a System notifications switch + Test notification button, and prefs sync to the server on save/load.
- Chat management: DELETE /api/conversations/:id (db.deleteConversation cascades messages/précis/task_runs/home_cards; lifecycle forget drops archived/unread + revokes rooms), GET /api/conversations annotates archived, rooms share already existed (POST /api/rooms). TopBar session switcher rows gained inline rename, share-link copy, archive/unarchive and two-step delete, plus an Archived section. Opening a #room= link joins and navigates (App mount effect).
- Message management: PATCH (user messages only, db.updateMessageContent) + DELETE /api/conversations/:id/messages/:msgId with message_updated/message_deleted SSE; ChatView action group gained Share, Edit (user only, inline form), two-step Delete; ProjectsView passes the same handlers. Deleted ids are tracked (deletedMessageIdsRef) so stale snapshots cannot resurrect rows.
- Evidence: npm run build exit 0; tsc exit 0; new tests/systemNotify.test.ts + tests/chatMessageActions.test.ts pass; notify/notifications/markBrowser/appShell/settings/topBar suites pass (two appShell source-string assertions updated for the merge call). Manual: temp-DB server prefs PUT/GET round-trip, POST /notifications/test returned soundPlayed+sent true (real paplay + notify-send on this machine), archive/share/delete conversation curls verified. Caveat: full-suite run showed load-timeout failures in python-spawning suites (mark.test.ts, terminalSafety, cardDelivery — pass standalone, same pattern as prior sprints); one notify.test.ts assertion pair from this change was fixed after that run and is being re-verified standalone.

### DONE 2026-12-15 — Agent browser Firefox binary fix + self-healing fallback
- Root cause: mise Playwright 1.65.2 expects firefox-1572; cache only had firefox-1586, so launchPersistentContext failed "Executable doesn't exist". Installed the matching build (firefox-1572, Firefox 159.0) into ~/.cache/ms-playwright.
- server/markBrowser.ts: findBundledFirefoxExecutable() scans PLAYWRIGHT_BROWSERS_PATH (default ~/.cache/ms-playwright) for the newest complete firefox-<rev> build; launchFresh retries once with executablePath on an executable-missing error only (other errors propagate). Tests in tests/markBrowser.test.ts (18/18).
- Evidence: probe launch OK + example.com title; live :3100 POST /api/browser/launch connected:true, goto example.com OK; fallback verified live by hiding firefox-1572 (launched via cached 1586, then restored). Caveat: the currently running :3100 process predates the fallback code — it works via the installed binary now; the fallback takes effect on next Mark restart. No user profile was touched (all probes used MARK_BROWSER_GECKO_PROFILE_DIR temp dirs; the one live launch used Mark's own dedicated profile as designed).
### DONE 2026-12-15 — Full UI optimisation pass (no visual/feature change, FPS-neutral or better)
- Bundle: main chunk 952K -> 448K. react-markdown/remark-gfm moved to a lazy MarkdownText chunk (168K, preloaded on ChatView mount, plain-text Suspense fallback) shared by ChatView + PageAndDraftCards via lazyMarkdown.tsx; vendor-react (222K) and vendor-motion (134K) split in vite.config.ts manualChunks for parallel parse + cross-deploy caching.
- Rendering: .message-cv (content-visibility:auto + intrinsic-size) on transcript rows, highlighted rows opt out for reveal() measuring. FPS A/B/A on the live 262-message transcript (headless Firefox, warmed up): wheel 60 / 60 / 59fps cv-off/on/off, >50ms frames 0/0/0 — neutral steady-state, removes offscreen layout/paint on long chats. (Unwarmed first-scroll numbers are image-decode/markdown-parse warm-up, identical with/without cv.)
- SkyCanvas: 1s telemetry now only re-renders when luminance crosses a 0.02 bucket or the 0.56 light/dark threshold (was setState every tick).
- CountdownCard: interval stops once the target passes (was re-rendering every second forever).
- useTranscriptScroll: ResizeObserver callbacks coalesced to one layout read per animation frame during streaming growth.
- Images: decoding=async on attachments, moon and landscape wallpapers.
- Evidence: npm run build exit 0 (index 447.6K/gzip 116K, MarkdownText 168K lazy, vendor chunks as above); tsc exit 0; chatViewPolish2/chatCardsPolish2/premiumMotion 66/66 (one SSR test updated to await the lazy chunk via pipeable streaming); live probes confirm markdown parses (262 bubbles, <p>/<strong> present) and wheel FPS above. Caveat: FPS measured in headless software-rendered Firefox — relative A/B only; steady-state cost there is the animated sky behind glass, which is unchanged by design (no fidelity traded away).
### DONE 2026-12-15 — Brave-only browser search, live chat preview, browser redesign (16:9, all themes)
- Search: server/agentBrowser.ts normalizeBrowserUrl now falls back to Brave Search and rewrites Google/Bing/DDG/Yahoo search URLs to Brave (query preserved; non-search pages untouched). Firefox prefs in server/markBrowser.ts set Brave as default/selected engine. Agent prompt: never Google in browser (verification walls), Brave only if browser search is unavoidable, web_search preferred. Tests in tests/agentBrowser.test.ts updated + rewrite cases.
- Chat preview: newest computer-use receipt renders LiveBrowserPreview (live frames + agent cursor) with the receipt screenshot as poster fallback (posterSrc) instead of a static screenshot; older receipts keep the static card. Live server restarted onto new code (single instance verified) — brave goto verified live: bare query and google.com/search URL both land on search.brave.com ("trains to delhi - Brave Search" tab).
- Home: browser mini-preview panel + its 3s status poll removed from HomeRail entirely (prop/import/state gone; App pass-site removed).
- Browser section redesign (AgentBrowserView full mode + SovereignWorkspaceModal): reference-style chrome — tab pills with per-tab close + new-tab, nav pill group (back/forward/reload), centered omnibox pill ("Search with Brave or enter a URL"), 16:9 landscape stage. Blank tabs show a new-tab home: Tools (Terminal, Vault workspace shortcuts wired via onOpenToolTab, More tools… expander) and Suggested (Brave Search, Mark, GitHub, Wikipedia). All prior controls/testids preserved (verification banner, Learn bar, Zen sync, retry, input dispatch). Verified by screenshots in dark (sky-night, prefs restored after) and light: /tmp/opencode/browser-redesign-darkmode.png, browser-redesign-light2.png.
- Evidence: tsc exit 0; npm run build exit 0; agentBrowser/agentBrowserViewPolish/workspaceModalPolish/topBarHomeRail/chatViewPolish/liveConversationPolish suites pass (source assertions updated for removed Home panel, WSM header, live-card testid). Caveat: server restart during verification left one orphan Gecko lock, cleared; exactly one server instance confirmed running new code after.
### DONE 2026-12-15 — Chat browser Expand opens the live workspace (not the screenshot)
- ChatView gained onOpenBrowserWorkspace (wired in App main chat + ProjectsView to open the Sovereign workspace on its Browser tab). Expand buttons and preview clicks on both the live receipt card and static screenshot cards now open the actual browser window; the screenshot lightbox remains only as fallback when no workspace opener is wired. Dismiss stops propagation so it never triggers expand.
- Evidence: tsc + build exit 0; chatViewPolish/chatViewPolish2/liveConversationPolish(2)/projectsPolish2 95/95; live click probe: Expand on a transcript browser card opened [workspace-browser-pane] with the redesigned chrome showing the live page (screenshot /tmp/opencode/browser-expand-check.png).
### DONE 2026-12-15 — Mark Pro usage unlimited (own API, not plan-metered)
- BillingSummary.unlimited (shared/types) + DEFAULT_BILLING unlimited:true; PATCH /api/billing validates it; POST /api/billing/plan 'pro' sets unlimited (pro2/pro3 clear it) with percent forced 0.
- server/usageMeter.ts: UsageState.unlimited — effective total Infinity, quota gate always allows, percent 0; snapshot serializes totalCredits/remainingCredits as null with unlimited:true (JSON-safe); module defaultUsageStore (agent path) starts unlimited. bumpCredits in agent.ts no longer clamps usedCredits or computes percent when unlimited.
- Settings: hub shows "N credits used · ∞ unlimited (own API)", empty bar, "Own API · no reset / Unlimited ∞"; Plans pro card now reads "Unlimited agent runs on your own API".
- Live migration: server restarted onto new code (single instance verified); stored row was pinned at 1000/1000 (100%) — PATCHed to unlimited:true, usagePercent:0 (usedCredits kept as lifetime count). GET /api/billing and /api/usage/meter confirm; screenshot /tmp/opencode/billing-unlimited-check.png.
- Evidence: tsc exit 0; build exit 0; tests/usageMeter.test.ts unlimited suite added (gate/snapshot/record/default-store) + settingsPolish/settingsVibePanel pass.
### DONE 2026-12-15 — Antigravity removed from Mark; TokenHarbor is the provider
- Node: agent.ts Antigravity CLI fallback (callAntigravityCli + branch) deleted; index.ts /api/antigravity/status + all /api/auth/antigravity/* routes deleted; markCoreClient OAuth helpers deleted; api.ts OAuth methods deleted; activeProvider validation no longer accepts 'antigravity'; live-config antigravitySupportsLiveAudio field removed (type + builder).
- Frontend: Settings Google Antigravity OAuth card, agy status fetch/state, provider option + agy model chips removed; memory-extraction and live-audio copy reworded; AgentCursor comment cleaned.
- Python core: backend/antigravity_oauth.py + antigravity_harness.py deleted; mark_api harness routing, fast-direct-stream, agy CLI fallback, internal /v1/internal/agy endpoints and /v1/oauth/antigravity/* routes removed; default model resolution now TokenHarbor (TOKENHARBOR_DEFAULT_MODEL = deepseek-v4-flash:free); bounded_response/mark_tools/handoff mentions updated. (Excision initially over-clipped _ensure_mark_core_toolset/_disabled_mark_toolsets/_prime_exact_model_context_cache, _MARK_CORE_* constants and the /v1/chat/tasks/<id>/cancel route — all restored from HEAD and verified by function-diff audit + py_compile + warmup.)
- Defaults/live prefs: activeProvider 'custom' (TokenHarbor), model deepseek-v4-flash:free — the model proven end-to-end in Mark (v4.1-flash:free works direct/prime-agent but Mark Core turns trip TokenHarbor free-tier burst 429s; v4-flash free replied in ~10s).
- Evidence: tsc + build exit 0; TS mark.test.ts 43/43, workflows/agentVibeApply/settings/appShell pass (assertions updated for removals/defaults); Python unittest markCorePolish+cua_core+task_run 84/84; live: antigravity routes 404, cancel route alive (400 validation), Python warmup clean, chat turn replied "Mark is back" on final build; grep antigravity across server/src/shared/backend = 0.

### DONE 2026-12-15 — Polish sprint run 2 (33 agents): vibe engine v2 + whole-app polish
- Orchestration: 33 parallel sub-agents (`opencode/muse-ember-1.1-free#max`, verified before launch): 32 builders (B01-B32, exclusive file ownership) + 1 researcher (`docs/mark-vibe-research-2026-12-15.md`). Timer/slice table: `docs/mark-sprint-timer-2026-12-15-run2.md`. Builders ran targeted suites only against `:memory:`/temp DBs; central integration + full verification by orchestrator. Safety gates untouched (CAPTCHA never auto-solved; OS input still positive-window-ID gated).
- Vibe: `vibeProfile.ts` v2 (code-switching, question style, >=2-sample gates), `memoryVibe.ts` (staleness decay, temp-disclosure x0.45, single-source cap 0.89, contested pairs), `vibeHook.ts` snapshot export + onboarding filter, agent prompt-hook application with measured step durations, live-voice `vibeFragment` in `/api/live/config`, `GET /api/vibe-profile` UI-visible inferred chips in Settings (Memory -> Dream & Notifications) with `vibeEnabled` opt-out clearing the cached fragment, explicit-save memory receipt + Undo chip, Soul tone preset chips, Dream runs history. Live-verified after restart: profile from 29 real user samples (brevity high, formality very low), 529-char fragment.
- Central fixes: `/api/search` LIKE escaping; `memoryContext` sensitive-text narrowed to credential-assignment shapes; autonomy daily-baseline spend; DB approval resolve guard; `saveMessageInner` ON CONFLICT update; bridge `ok:False` on CDP error + bounded reads; handoff honest fallback; `projectId` into both memory-context call sites.
- Test-harness fixes (assertions unchanged): mark.test python execs async (7 sites, worker-RPC timeouts gone); python-heavy tests 300s bounds; conversationRename self-seeding; global `testTimeout: 30000` (vite.config.ts); chatViewPolish lazy-markdown pipeable-SSR render; terminalSafety async exec; QA harness app-native theme per view (measured == rendered).
- Verification: `npm run build` exit 0 (vendor-react/vendor-motion split); full Vitest run4 **2865/2865 across 144 files** (runs 1-3: 2773p/5f, 2861p/4f, 2863p/2f — load timeouts on a load-~20 machine plus 2 real test bugs fixed between runs); Python discovery 520 OK; deep stress 1200 msgs pass (3.2s); QA harness ok=true 0 warnings 0 console errors (dark/light/mobile measured correctly); screenshot tour on isolated seeded DB: quiz card desktop+mobile, vibe panel, Soul chips, workspace terminal, honest no-key live modal, 0 page errors — evidence `~/.local/share/opencode/files/docs/mark-sprint-qa-2026-12-15/`.
- Live activation: node + python restarted 17:44 IST (SIGTERM ignored -> SIGKILL, ports freed, WAL recovered); python ready:true (warmup 19.5s), `/api/vibe-profile` + live vibeFragment verified live.
- Caveats: checklist item 12 stays unticked (recorder timing audit not re-run; tour/build/suite done). Forced-light theme over dark dusk sky leaves translucent TopBar chrome low-contrast (pre-existing, identical pre-sprint). Briefing claim-before-budget residual, uncapped `skills_guard` scan path, unconfigured embedder, honest-queued phone, two-memory debt all remain as documented.