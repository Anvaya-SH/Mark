# Lark

A full-stack personal AI operating system inspired by & reconstructed from Hark's Generative UI architecture.

## Quick Start

```bash
npm install
npm run dev
```

- **Frontend (Vite + React 19)**: `http://localhost:5173`
- **Backend (Express + SSE + SQLite)**: `http://localhost:3100`

Or run production build:

```bash
npm run build
npm start
```

## Capabilities Included

- **Physical WebGL Atmospheric Sky (`public/wallpaper/sky.html`)**: NOAA solar + Meeus lunar coordinates, Open-Meteo cloud cover/visibility/weather, Oklab grading, 33³ LUT PNG, and automatic luminance-driven Dark/Light glass transitions.
- **Continuous Squircle Surface Engine (`src/lib/squircle.ts`)**: Apple continuous Bezier rounded corners with SVG ring strokes and frosted blur (`material-frost`).
- **Generative UI TSX Widget Runtime (`src/components/WidgetRuntime.tsx`)**: Dynamic Sucrase TSX compilation with React Native Web & SVG primitives, 346-key adaptive Light/Dark widget style tokens, folded card masks, and live actions.
- **18+ Inline Generative UI Chat Cards (`src/components/cards/*`)**: Product Grid & List, Flight List, Sortable Table, Calendar `.ics` Card, Code Card, Markdown Summary & PDF Reader, Interactive Pages (`WebsiteHero`, `/site/:id`, `SiteComments`), Editable Text Templates, Order Summary + Lark Card payment authorization, Live Call Plans + Transcript + Audio Player, Choices, Action Items, Link Unfurling, and Connector setup.
- **Autonomous Hybrid Agent (`server/agent.ts`)**: Built-in live web/weather/HackerNews/GitHub/unfurl agent out-of-the-box, plus configurable OpenAI / Anthropic / Gemini keys in **Settings -> API Keys & Models**.
- **Full Sub-Apps**: Collapsible Home Rail with Proactivity Cards, Weather, Custom Panels & `+ Create a new panel`; Global Search (`Cmd/Ctrl+K`); Projects & Lock PIN; Wallet / Lark Card; Scheduled Tasks; 20+ Connectors; Memory; Soul Prompt; Theme + Time Scrubber; Plans (`pro`, `pro²`, `pro³`).
