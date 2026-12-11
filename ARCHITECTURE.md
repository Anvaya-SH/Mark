# Lark — Technical Architecture (Reconstructed from Hark)

Lark is a full-stack personal AI operating system featuring a continuous conversational stream, dynamic physical sky wallpaper, frosted glass material system, Apple continuous squircle geometry, a sandboxed TSX Generative UI widget runtime, rich inline chat cards, autonomous tool execution, scheduled tasks, projects & live interactive Pages, Wallet/Lark Card controls, and persistent Memory.

## 1. Visual & Material Foundation
- **Atmospheric WebGL Sky Engine (`public/wallpaper/sky.html`, `src/components/SkyCanvas.tsx`)**:
  - Fragment shader renders a multi-stop atmospheric sky gradient computed from NOAA solar coordinates, Meeus lunar phase/position, live Open-Meteo cloud cover / AOD / visibility, and city skyglow, passed through Oklab color grading and a 33x33x33 3D LUT PNG.
  - Emits bottom-weighted luminance `lum` (`0.1*c0 + 0.2*c1 + 0.3*c2 + 0.4*c3`) over `postMessage` so `Auto` theme seamlessly switches `.theme-light` vs `.theme-dark` with an `0.8s cubic-bezier(.45, 0, .55, 1)` transition.
- **Continuous Squircle Geometry (`src/lib/squircle.ts`)**:
  - Exact Bezier superellipse path generator producing SVG `clip-path` and hairline stroke overlays for pill buttons, frosted surfaces, message bubbles, and widget cards.
- **CSS Token Architecture (`src/styles/tokens.css`)**:
  - Frosted glass surfaces (`--regular-bg`, `--thin-bg`, `--composer-bg`, `--bubble-user-bg`, `--bubble-agent-bg`) paired with `backdrop-filter: blur(24px)`.

## 2. Generative UI Widget Runtime (`src/components/WidgetRuntime.tsx`)
- Compiles untrusted widget TSX (`WidgetPresentation.body`) on the fly via **Sucrase** (`transforms: ['typescript', 'jsx']`, classic JSX runtime) into a React component `LarkRemoteWidget(props)`.
- Injects controlled primitives (`View`, `Text`, `Image`, `Pressable`, `ScrollView`, `ReactNative`, `ReactNativeSvg`, `widgetStyle`, `environment`).
- Style resolution merges the 346-key dark/light token theme (`shared/widget-styles.json`) for charts (`chartBar`, `chartLine`, `sparkline`, `range`), day/calendar grids (`dayGrid`, `dayHero`), rings (`ringVectorProgress`), heatmaps, streak dots, and entry rows.
- Automatic card fold management (`maxCollapsed = 360px`) with smooth masked blur feathering and hover expand toggle.

## 3. Inline Generative UI Chat Cards (`src/components/cards/*`)
Lark resolves assistant messages via a strict presentation discriminator supporting:
- `product_grid` / `product_list`: multi-column grid or horizontal row cards with photo lightbox, host mark badges, ratings, and tabular-numeral prices.
- `flight_list`: carrier badge, route codes, departure/arrival times, stops, duration, and price.
- `table`: structured comparison tables with column sorting and expandable clips.
- `summary` / `website_hero` / `site_comments`: rich Markdown reports & standalone interactive Pages (`/site/:projectId`) with print-ready PDF export (`/api/messages/:id/pdf`) and inline page comments.
- `calendar`: date tile + event details + `.ics` calendar export.
- `code`: language header, monospace `<pre>`, copy & fold controls.
- `text_template`: editable email/message draft with inline editor, copy, and direct Send action.
- `order_summary`: itemized checkout card with fee breakdown ledger and interactive **Lark Card** payment authorization.
- `call_plan`: live phone call state machine (`planned` -> `ringing` -> `connected` -> `completed`), real-time `call-transcript` log, and seekable Web Audio `call-recording-player`.
- `choices`, `action_items`, `links`, `images`, `connect_connector`, `declined`, and `scheduled-task-pill`.

## 4. Real-Time SSE Sync, Scheduler, & Agent Backend (`server/*`)
- Persistent `node:sqlite` datastore (`data/lark.db`).
- Dual SSE streams (`/api/sync/conversation`, `/api/user/events`) with instant snapshot delivery, granular patch events, and polling fallbacks.
- Hybrid Agent (`server/agent.ts`): uses OpenAI / Anthropic / Gemini APIs when keys are supplied in Settings, or runs the built-in multi-tool autonomous runtime (live Open-Meteo weather, URL metadata unfurling, GitHub repo lookup, Hacker News tech digest, TSX widget compiler validation, interactive HTML Page synthesis, call simulator, and scheduler) out of the box.
