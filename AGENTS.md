# AGENTS.md — Mark

Instructions for any AI agent (OpenCode, Codex, Claude, Cursor, …) working in this repo.
Read this first, then `docs/premium-polish-goal.md`, then the file you are about to touch.
This file is the single source of truth for *how to work here*. If another tool expects
`CLAUDE.md`, point it here — do not maintain a second copy that can drift.

## What Mark is

Full-stack personal AI OS reconstructed from Mark's Generative UI architecture:
continuous chat stream, live WebGL sky wallpaper, frosted-glass surfaces, sandboxed
TSX widget runtime, rich inline chat cards, autonomous agent + tool execution,
scheduled tasks, projects/Pages, Wallet/Mark Card, layered persistent memory.
See `README.md` (capabilities) and `ARCHITECTURE.md` (system design) — trust those
over guessing, and update them when you change an invariant they describe.

## Read-first order (every session)

1. `git status` + `git branch --show-current` — know what is dirty before touching anything.
2. This file.
3. `docs/premium-polish-goal.md` — current component checklist, Mark measured values, progress log.
4. `docs/mark-premium-audit.md` — measured Mark values and known Mark gaps.
5. `ARCHITECTURE.md` sections relevant to your change.

## Commands (exact — do not invent variants)

| Task | Command | Notes |
|---|---|---|
| Dev (API + web) | `npm run dev` | API `:3100`, Vite `:5173`, Vite proxies `/api`, `/trpc`, `/uploads` → `:3100` |
| Typecheck + build | `npm run build` | `tsc --noEmit && vite build` — must pass before calling UI work done |
| Production | `npm start` | Serves `dist/` on `:3100`; Node server supervises Python `backend/mark_api.py` (`backend/.venv/bin/python`) on `:3101` |
| Tests | `npm test` | `MARK_DB_PATH=:memory: vitest run` — never run tests against the real `data/mark.db` |
| One test file | `npx vitest run tests/premiumMotion.test.ts` | Prefer targeted runs while iterating, full suite before done |
| Desktop launcher check | `scripts/mark-app.sh --check` | Health of `:3100` + `:3101`, build presence, desktop file |

## Repo map

| Path | What lives there |
|---|---|
| `src/` | React 19 frontend. `App.tsx`, `main.tsx`, `components/`, `lib/` (`api.ts`, `motion.ts`, `perf.ts`, `squircle.ts`, `sweep.ts`), `styles/tokens.css` |
| `src/components/cards/` | Inline Generative UI chat cards, dispatched by `MessageCardDispatcher.tsx` |
| `src/components/ui/` | Shared button/field/overlay primitives — reuse these before hand-rolling |
| `server/` | Express 5 API + SSE sync, hybrid agent (`agent.ts`), memory engine/retrieval/context, browser/computer-use drivers, vault, scheduler helpers |
| `shared/` | Cross-boundary types (`types.ts`) and `widget-styles.json` (346-key widget theme). Frontend and server import from here — keep contracts in sync on both sides |
| `public/wallpaper/sky.html` | The WebGL atmospheric sky (NOAA/Meeus/Open-Meteo, Oklab grading, 33³ LUT). Parent talks to it via `postMessage` (`setFps`/`setScale`/`setPaused`, luminance `lum`) |
| `mark-backend/` | Previous Python core, inactive rollback only (env-only relaunch via `MARK_BACKEND_DIR` + `MARK_PYTHON_BIN`); leave intact — do not delete or edit without cutover review. Treat as a separate codebase with its own conventions |
| `backend/` | Live fresh upstream Hermes headless core (NousResearch/hermes-agent @ `f0c5acb`) + Mark transport (`backend/mark_api.py`, entry `backend/.venv/bin/python backend/mark_api.py`), supervised by Node on `:3101`. Provision with `npm run setup:backend` — see `backend/MARK_UPSTREAM.md` |
| `tests/` | Vitest suites mirroring surfaces: `mark.test.ts` (contract/tool catalog), `premiumMotion.test.ts`, `agentBrowser`, `cursorDriver`, `browserChallenge`, `customProvider`, … |
| `data/mark.db` | Live `node:sqlite` datastore — untracked, never commit, never use in tests |
| `extensions/mark-zen-bridge`, `docker/` | Browser extension bridge and micro-VM image — peripheral, do not touch unless asked |

Aliases (in both `tsconfig.json` and `vite.config.ts`): `@/*` → `src/*`, `@shared/*` → `shared/*`.

## Golden rules — how the best output is produced here

Distilled from earlier sessions (`docs/premium-polish-goal.md` progress log is the record):

1. **ONE component at a time.** Polish a single surface against Mark's measured
   values, verify it, then move on. No bulk restyles, no drive-by refactors of
   neighbouring components in the same change.
2. **Measure, don't guess.** "Looks right" is not done. Done = screenshot(s) in
   every relevant state + computed styles / pixel deltas in px and ms matching the
   target. For motion, verify timing with the WAAPI recorder / animation sampling,
   not by eye.
3. **Match Mark, keep Mark.** "Best version possible" = Mark matches Mark's measured
   geometry, motion timings and restraint on every surface, *while keeping Mark's
   extra buttons and features* — restyled into Mark's flat language, never removed
   to achieve parity. Restraint is the premium signal: flat surfaces, hairlines,
   no decorative chrome, no glow unless the agent is actually running.
4. **Evidence before claims.** Read the actual files, run the actual build/tests,
   take the actual screenshot. Never report "verified/fixed" from reasoning alone.
   If a check fails or was not run, say so plainly.
5. **Smallest change that solves it.** Edit the token, the one component, the one
   function. Preserve surrounding code, naming, and style. Surface creep is a defect.
6. **Respect the dirty tree.** This repo is routinely mid-flight on
   `feat/liquid-glass` with large uncommitted work. Check `git status` first,
   treat unfamiliar modifications/deletions as the user's in-progress work,
   never revert, stash, clean, or `git add -A` without being asked. Stage specific
   files only, only when asked to commit.
7. **Safety gates are features, not obstacles.** Agent-browser and OS-input
   hard gates (below) exist because un-gated automation polluted the user's own
   windows during testing. Do not loosen them to make a test pass.
8. **Log progress where the next agent will find it.** When a component from the
   checklist is finished, append a dated entry to `docs/premium-polish-goal.md`
   in the existing style (what changed, measured evidence, caveats). Update
   `ARCHITECTURE.md` when a system invariant changes. Update this file only when
   the working rules themselves change.

## Workflow for any change

1. **State the target in numbers first** — which component, which Mark measured
   values (px / ms / alpha / radius), which states (idle, typing, long text,
   cleared, dark, light, reduced-motion, low perf tier).
2. **Read the surface** — component, its tokens in `src/styles/tokens.css`, and
   any `tests/*` covering it. Check both themes; most "bugs" here are one theme
   or the inverted/primary variant.
3. **Make the smallest edit** in the token/component layer, following existing patterns.
4. **Verify, in this order:**
   - `npm run build` (typecheck) — always.
   - Targeted test file, then `npm test` if the change crosses surfaces.
   - Visual: run the app (`npm run dev` or the production server on `:3100`),
     screenshot rest + active/interaction states, compare computed styles and
     geometry against the numbers from step 1. Motion ⇒ recorder timing audit.
   - Performance sanity: no new layout shift, no global glass-motion where it was
     scoped, no eager load of heavy modules (lazy views, lazy Sucrase).
5. **Report honestly:** what changed, the measured numbers/screenshots/test results,
   and explicit caveats or anything blocked on the user. Prefix log entries with
   `DONE` only after step 4 passes; use `BLOCKED ON USER` when user action is the gate.

## Mark fidelity — measured references (summary)

Full tables live in `docs/mark-premium-audit.md` and `docs/premium-polish-goal.md`.
Non-negotiables while working:

- **Scene clock 200ms** — one custom ease shared by rail, chat, composer, tab pill.
  Mode/theme crossfade `.8s cubic-bezier(.45,0,.55,1)`.
- **Composer:** 48px pill, textarea 15px, padding 14.5/16, bare 32px glyphs inside,
  white circular send appears when text present. No focus outline box, no layout
  shift while the placeholder cycles (absolutely stacked spans, fast exit on typing).
- **Buttons:** clear buttons read as buttons (subtle fill + hairline ring); bare
  variant only inside filled containers; inverted primary = white pill, dark text;
  120ms press scale. Icon circles 48px.
- **Bubbles:** radius 24, padding 14.5/16, 15px/19px, agent `.7` alpha / user
  `.3–.38`, no border, no blur, opacity-only entrances (agent 500ms / user 400ms).
- **Thinking:** 4 dots, 1450ms, stagger 203ms; dots fade out, "Read" receipt
  200ms blur swap. Narration pill is a ghost outline with a 467ms text swap.
- **Layout anchors:** rail 420px, chat column 512px centred, settings column
  ~548px with 56px rows, search pill ~620px on a blurred scene.
- **Typography:** text ramp primary → secondary 50% → tertiary 30%; serif carries
  major headings/prices/plans (Newsreader first in stack; GT Standard/Mark Serif
  are proprietary — do not chase them).
- **Flat over glassy on content surfaces; glass is for chrome.** When in doubt,
  remove a border/shadow/blur before adding one.

Known past traps (don't reintroduce): in-flow placeholder spans causing 6px
layout shift; inverted-primary branch forcing dark text onto dark pills
(black-on-black); focus glow lingering after the agent stops; mode-transition
lag making the composer feel delayed; global WebGL glass motion tanking
HomeRail/ChatView scroll (motion is scoped — see `ARCHITECTURE.md` §8).

## Performance rules

- The steady-state cost drivers are the full-screen WebGL sky and
  `backdrop-filter` glass. Everything goes through the tier probe in
  `src/lib/perf.ts` (`initPerf()` before first paint): `high` / `balanced` /
  `low` (20fps sky, no backdrop-filter, reduced motion). Never bypass tiers with
  one-off media queries or inline blur values — use the `--fx-glass-*` variables.
- Motion is scoped, not global: animated glass only where `GlassMotionProvider`
  wraps it (`src/App.tsx` main screen). Settings/projects/modals use static
  `.glass-panel` surfaces.
- Heavy views (`SettingsView`, `ProjectsView`, modals, search) stay `React.lazy`;
  Sucrase (widget compiler) loads only when a widget actually compiles.
- Respect `prefers-reduced-motion` (`MotionConfig reducedMotion`, CSS guards).

## Backend, agent & browser safety

- Ports: Node API `:3100`, Vite `:5173` (dev), Python backend `:3101` supervised
  by `server/index.ts`. Production serves the built `dist/`.
- Data: SQLite at `data/mark.db` (gitignored). API keys/models are configured in
  Settings and stored via the vault — never hardcode, print, or commit secrets.
- The default agent browser is Mark’s isolated headless Gecko session (profile
  `~/.local/share/mark/browser-gecko`); tests must use a temporary
  `MARK_BROWSER_GECKO_PROFILE_DIR`. Never drive the user's Chrome/Zen windows
  or reuse their profiles. Legacy Chromium is opt-in and uses its own profile.
- OS-level input (CUA/ydotool/wtype) is hard-gated on positively identifying
  Mark's own window. CUA pixel/token clicks are blocked on Niri by capture
  attestation — the driver falls through to CDP/calibrated input automatically.
  Do not "fix" a failed OS-input test by typing into whatever window is focused.
- **CAPTCHA/image challenges: never auto-solve.** Detection stops cleanly and
  escalates to the user by design (Turnstile/managed verification passes;
  reCAPTCHA/hCaptcha checkbox challenges may need the user to seed trust once
  in the Browser & Zen pane). Report it as blocked-on-user, not as failure.
- The live tool catalog is asserted against the runtime in `tests/mark.test.ts`:
  if you add/remove a tool, update `server/agent.ts` (`MARK_TOOL_GROUPS`) and the
  test expectations together, or the suite fails by design.

## Code conventions (inferred from the repo — follow them)

- TypeScript strict, ESM (`"type": "module"`), `allowImportingTsExtensions`,
  JSX `react-jsx`. `noUnusedLocals/Parameters` are off — still don't leave dead code.
- React 19 + function components; `framer-motion` for animation (with the shared
  motion tokens in `src/lib/motion.ts` / `src/lib/sweep.ts`, not ad-hoc easings
  scattered per component).
- Styling: Tailwind CSS v4 (via `@tailwindcss/vite`) layered over the token system
  in `src/styles/tokens.css`. Prefer existing CSS variables/tokens over new
  hardcoded colors, radii, or durations. `components.json` (shadcn, new-york)
  maps `@/components/ui` — keep new primitives there.
- Icons: HugeIcons (`@hugeicons/react`, `src/components/MarkIcons.tsx`).
  `lucide-react` and `sonner` were deliberately removed — do not re-add them.
- Shared contracts go in `shared/types.ts`; widget styling in
  `shared/widget-styles.json`. Server and client both consume them.
- Tests mirror the change: motion/token changes belong in
  `tests/premiumMotion.test.ts` style assertions (values, not snapshots of vibes).

## Git conventions

- Current branch: `feat/liquid-glass` (work happens here; `main` is the baseline).
- Commit style observed: `feat(ui): …`, `fix(backend): …`, `perf(ui): …`,
  `chore(ui): …` — scoped, imperative, one logical change per commit.
- Never commit `data/`, `node_modules/`, `dist/`, `*.db*`, or secrets (see `.gitignore`).
- Do not commit, push, or open PRs unless the user asks. When asked, stage the
  specific files for that change only — the tree is usually carrying unrelated
  in-progress work.

## Definition of done

A change is done when **all** of these hold:

- [ ] Matches the stated measured target (px/ms/alpha), in both themes and all relevant states
- [ ] `npm run build` passes; targeted tests pass; full `npm test` passes if cross-surface
- [ ] Screenshot evidence (and recorder timing for motion) inspected by the agent
- [ ] No layout shift, no perf-tier regression, no removed Mark-only feature
- [ ] Progress logged in `docs/premium-polish-goal.md`; architecture doc updated if invariants changed
- [ ] Report states caveats honestly — what was *not* verified is named, not hidden