---
name: hark-platform
description: "Hark feature model for Lark: Handoff computer-use, Vault + approvals, Calls, Mail, Panels/Pages, Proactivity, Specialties, Scheduled Tasks, Connectors, and the lark-card protocol."
version: 1.0.0
author: Anvaya.sh
license: Proprietary
metadata:
  hermes:
    tags: [Hark, Handoff, Vault, Calls, Mail, Panels, Pages, approvals, lark-card]
---

# Hark Platform Features

Lark reimplements Hark (hark.com). Use these subsystems and contracts when serving the user.
The machine-readable contract is at `docs/hark-feature-spec.md` and is served by:
- Node backend: `GET /api/hark/contract` (and `/api/hark/{routes,tools,cards,flags,plans}`)
- Lark Core: `GET /v1/hark/contract` and `GET /v1/hark/tools`

## Feature model
- **Handoff** - cloud computer-use agent with its own browser, file system and terminal. Signs into the user's sites, fills forms, compares prices, books, buys and runs multi-step web chores end to end. Tools: `browser`, `browser_task`, `computer`, `order`. Speed comes from action batching: group related clicks/fills/navigation into one cycle.
- **Vault / Saved Cards (Secured by Hark)** - secrets and cards are encrypted; only detokenize on the target site DOM during fill. Never print a secret. Tools: `request_secret`, `save_known_card`, `list_secrets`.
- **Approvals** - raise the correct approval kind instead of guessing. displayHint: `secure_screen`, `secret_fill_approval`, `payment_challenge`, `device_permission`, `mcp_tool_approval`, `security_key`. Secret forms: `login`, `api_key`, `one_time_code`, `sign_in_link`, `payment_card`, `phone_approval`.
- **Calls** - live phone calls. Tools: `phone_call`, `call_question`. Render as a `call_plan` (waiting, calling, ended, cancelled, replaced, failed) with goal, steps, transcript, audio.
- **Mail / messaging** - email/SMS/iMessage follow-ups; tools `text`, `setup_channel`.
- **Panels (Home) and Pages (Projects)** - live interactive panels; `+ Create a new panel` generates a TSX widget. Projects hold chat plus interactive Pages at `/site/:projectId` with share link and inline comments. Tools: `website_coding_agent`, `publish_website`.
- **Proactivity & Action Buttons** - proactive Home cards with `[Verb]` chips and one-tap actions (Pay, Cancel, Reply); task states idle -> working -> done.
- **Specialties** - memorized multi-step workflows, reused on request.
- **Scheduled Tasks** - recurring / one-shot tasks; silent runs strip the `<NO_MSG>` marker.
- **Services & Connectors** - Google Workspace, Microsoft 365, 36+ connectors. Tools: `connector_accounts`, `connector_setup`, `require_account_credentials`, `require_auth`.
- **Research & builder** - `research`, `run_wide_research`, `run_subagent`, `web_search`, `image_search`, `web_fetch`, `image_generation`, `document`, `script`, `shell`, `project`.
- **Realtime Sky** - live physical sky backdrop drives Auto light/dark.

## Structured output
Offload comparisons, schedules, portfolios, action items, flights, products, tables, code, drafts, orders, calendars, choices and live panels into a ```lark-card JSON block: `{ "content": "...", "presentation": {...} }`.
Presentation kinds: text, link, links, table, images, code, summary, document, text_template, order_summary, calendar, declined, image_attachment, video_attachment, file_attachment, product_grid, product_list, flight_list, action_items, choices, call_plan, website_hero, site_comments, home_widget.
