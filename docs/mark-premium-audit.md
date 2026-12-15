# Mark Premium Audit (mark.com/chat, measured 2026-12-11)

Method: live in-app-browser study of the already-open mark.com/chat tab —
screenshots at rest and mid-task, computed styles, :root CSS variables,
loaded fonts, running Web Animations, plus three live tasks run in Mark:
memory save, Home panel creation, and a computer-use browser task.

## Mark measured values

### Scene & surfaces
- Always-dark scene over a navy sky gradient (auth sky tokens
  `#161f39` -> `#3e4570`); body background transparent over the sky canvas.
- Text: primary `rgb(245,245,247)`, secondary 50%, tertiary 30%
  (six-step opacity ramp 5-90%).
- Bubbles: agent `rgba(29,29,31,.7)`, user `rgba(29,29,31,.3)` — translucent,
  flat, no border/shadow; radius 24px, padding 14.5/16, type 15px/19px.
- Composer: `rgba(29,29,31,.618)` pill. Cells: white 5%. Connector cells 20%.
- Strokes: primary `rgba(245,245,247,.14)`, secondary `.07`.
- Accents are soft pastels: success `#96F0B0`, info `#A1D0FF`,
  loved `#F68EE6`, attention `#FF4D00`.
- Panel skeleton fill: `rgba(255,255,255,.05)`.

### Typography
- UI: `GT Standard L` 300-700 (+italics), mono: GT Standard Mono.
- Documents: `Mark Serif` — heading measured 20px/26px, weight 500.
- Body/UI sizes: 15-16px, line-height ~1.27 (19px at 15px), weight 400,
  buttons 15px/500.

### Motion system
- Mode transitions: `--mode-dur: .8s`, `--mode-ease: cubic-bezier(.45,0,.55,1)`.
- Button press: `scale .12s ease-out` (+ color/bg .15s). Selected tab is a
  white pill `#f5f5f7` on dark text, 15px/500, radius 9999px.
- Message enter: opacity .4s ease-out. Height changes:
  .25s `cubic-bezier(0.38,0.7,0.125,1)`.
- Thinking indicator: 4 SVG circles, 1450ms linear, staggered delays
  0 / 203 / 406 / 609ms, scaling to ~1.26x while rising, base opacity .42
  (rendered beside the "Read" receipt under the last user bubble).
- Running narration: ghost outlined pill under the latest bubble
  ("Crafting your panel", "Opening example.com", "Listing your panels");
  text swaps use a 467ms `linear(...)` custom ease (rewind feel).

### Task flows observed live
1. Memory save: prompt -> thinking dots at bubble corner -> plain reply
   bubble confirming. No extra ceremony.
2. Panel making: assistant bubble "…is building now…" -> narration pill
   ("Listing your panels" -> "Crafting your panel") -> in-place skeleton
   card at the TOP of Home (shimmer 1600ms + 2400ms layers, cancel x)
   -> live panel replaces skeleton in place, rail contents shift down.
3. Computer use: bubble "Opening example.com in the browser now, sir."
   (domain muted) -> large in-stream computer preview card (rounded,
   live browser screenshot, expand + close round buttons) with running
   narration pill beneath -> completion pill inside the card
   ("✓ Opened example.com, no heading found") -> final reply bubble.

## Mark gaps found (with evidence)

| Area | Mark | Mark (before) | Fix |
|---|---|---|---|
| Scene | dark navy always | live profile was light theme on cream sky | default live prefs to dark (reversible) |
| --mode-dur | .8s / (.45,0,.55,1) | 0s / (0.22,1,0.36,1) | adopt Mark values in :root |
| Text hierarchy | secondary .50, tertiary .30 | .78 / .58 (dark), .74/.56 (light) | align both themes |
| Bubbles | .70 agent / .30 user | .88 / .80 dark, .96/.86 light | .70/.38 dark, .84/.62 light |
| Composer | .618 | .84 dark / .88 light | .62 dark / .72 light |
| Cells | .05 | .08 dark | .05 |
| Skeleton fill | .05 | fill-tertiary .11 | new --panel-skeleton-fill .05/.06 |
| Serif | Mark Serif (soft book serif) | Instrument Serif first (didone) | Newsreader first in stack |
| Narration pill | ghost outline, muted, 467ms text swap | filled glass pill, instant text swap | ghost style + keyed AnimatePresence text (467ms) |
| Panel reveal | ~.4s ease-out land | 260ms overshoot spring | .45s ease-out + blur (CSS + WidgetCard) |
| Typing dots | 1450ms, stagger 203ms | already identical | — keep |
| Bubble-in | opacity .4s ease-out | framer .44s blur/y/scale (assistant), dead .mark-bubble-in CSS | keep framer; note dead CSS |
| Shimmer | 1600ms | 1.6s (.65,0,.35,1) | — keep |
| Press scale | .12s ease-out | .12s ease-out | — keep |

## Deferred (P2, needs plumbing, not motion)
- In-stream computer preview card parity: Mark renders the live computer
  screenshot as a large card inside the chat with a completion pill.
  Mark has computer-use screenshot receipts + the new Home agent-browser
  mini preview; a full in-stream card needs tool-result -> presentation
  plumbing in agent.ts (screenshot attachment on the reply message).
- GT Standard / Mark Serif are proprietary; Newsreader/Inter Tight are the
  closest openly-loadable stand-ins already bundled.
- Panels as iframes (Mark) vs Mark TSX widgets: not a visual gap; skip.

## Implemented in this pass
Tokens (mode, text ramp, bubbles, composer, cells, skeleton fill),
serif stack order, ghost narration pill with keyed 467ms text transitions,
panel-reveal .45s ease-out (CSS + WidgetCard), live theme -> dark.
See tests/premiumMotion.test.ts.


## Remaining surfaces (studied 2026-12-11, second pass)

- Projects (empty state): near-empty dark scene, muted "New project",
  title in white, centered bottom composer pill with history button and
  white circular send. Restraint is the premium signal: no chrome.
- Settings: centered ~560px column; avatar + 28px name, muted email;
  grouped cards (radius ~20, hairline dividers, chevron rows);
  "mark pro" wordmark in serif with italic muted "pro" + white Upgrade
  pill; full-width muted Sign Out pill; lone circular x close.
- Search: full-screen dark scrim with soft glow spots, one centered
  pill input (~620px) with search glyph. Nothing else.
- Pricing (mark.com/pricing): pure black, serif display headings
  (44px regular "Subscribe to mark pro"; tier names 40px/700 with
  italic muted suffixes), one large rounded container card, white
  pill CTAs, tiny white usage pills, muted check list. Serif carries
  every major heading/price — Mark plans/document headings should too.

## P2 status update

- In-stream computer preview card: IMPLEMENTED. Turns that drive the
  browser (activity via /api/browser/action) or the computer-screenshot
  branch now attach metadata.computerUseScreenshot (+ browserSummary)
  to the assistant message (persisted via messages.metadataJson).
  Chat renders the Mark-style card: 24px radius live preview,
  bottom-left white completion pill (check + summary), bottom-right
  expand (lightbox) and dismiss round buttons, .45s blur entrance.


## Non-app surfaces (second pass)

- / and /login redirect to /chat when signed in; no separate landing/auth surface is reachable signed-in.
- /features and /about are 404s: black page, 80px serif "404", hairline footer columns (Company / Resources / Legal), crescent mark, "Hi, <user>" pill top-right.
- /manifesto: near-black video hero ("Scroll to Explore", Watch Full Video pill), 80px/89.6 serif regular headline.
- /using-mark: centered 44px serif title, muted slate centered intro copy, hairline accordion rows with + affordances, 32px serif section headings.
- /pricing (measured earlier): 44px serif H1, 40px serif tier names with italic muted suffixes, serif prices, white usage pills — Mark Plans now mirrors this (44px serif prices, serif tier names with italic muted "pro" + superscripts, usage pills).

