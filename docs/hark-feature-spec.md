Completed the full audit of Hark's Settings/Vault/Calls/Mail/Pages/Panels, the Home launch-video card interaction, all `assets.hark.com` JS bundles & router paths, Handoff/approval/batching mechanics, and `hark.com` / `handoff.computer` documentation.

---

### 1. Hark Settings, Vault, Wallet, Security & Hidden Routes (Live Inspection)

#### Visible Settings Root (`https://hark.com/settings`)
- **Profile Header**: Avatar (`VK`), `Vishwajit Kadam`, `vamex2612@gmail.com` (`Change profile photo` button)
- **Search settings**: Live filter input across settings entries (queries for `vault`, `handoff`, `voice`, `call`, `memory`, `card`, `language` returned `"No settings match 
"`; `"mail"` matched `Marketing emails`).
- **Top-level Sections**:
  1. **Usage and plan** (`/settings/billing`) 
 Current tier `hark pro`, `Upgrade` button, two usage progress bars (`15% of daily limit used` 
 resets Tomorrow at 3:15 PM; `15% of monthly limit used` 
 resets Jan 7, 2027 at 3:14 PM).
     - **Plans** (`/plans`, linked from `Upgrade`):
       - **hark pro**: Free to use. Never see ads. Do it all.
       - **hark pro
 more usage`, `$20 / month` (`Upgrade to pro
`).
       - **hark pro
 more usage`, `$100 / month` (`Upgrade to pro
`). (Note: bundle `3p2RF3G2.js` also contains tier enums `["free","pro","scale","pro4"]` and `20
` copy).
  2. **Profile** (`/settings/profile`) 
 `Name` (`Vishwajit Kadam`), `Nickname` (`What should hark call you?`), `Birthday` (`1992-12-18`), `Email` (`vamex2612@gmail.com`), `Phone` (`Add your phone number` + `Add`), `Home`, `Work` (`Job title`, `Company Name`).
  3. **Scheduled tasks** (`/settings/scheduled-tasks`) 
 Lists scheduled tasks (currently `"No scheduled tasks yet."`).
  4. **Connections** (`/settings/connected-accounts`) 
 Connected accounts (`Google 
 vamex2612@gmail.com`) + `Suggested` catalog (36 connectors).
  5. **Wallet** (`/settings/connected-cards`) 
 **Hark Card** (`Request` an invitation to the Hark Card 
 prepaid Visa debit cards issued by Lead Bank via Stripe with funds at Fifth Third Bank N.A., Member FDIC) + `Add a new card` (vaulted payment cards).
  6. **System Preferences** (`/settings/system-preferences`):
     - **Theme** (`/settings/system-preferences/theme`) 
 `Auto` / `Light` / `Dark`
     - **App Language** (`/settings/system-preferences/language`) 
 30 locales (`English`, `Afrikaans`, `catal
tina`, `dansk`, `Deutsch`, `
ol`, `suomi`, `Filipino`, `fran
ais`, `magyar`, `Indonesia`, `italiano`, `
`, `norsk bokm
l`, `Nederlands`, `polski`, `portugu
s (Brasil/europeu)`, `rom
`, `svenska`, `T
`)
     - **Data Management** (`/settings/system-preferences/data`):
       - `Marketing emails` checkbox (`Receive news, feature updates, and offers from Hark.`, checked)
       - `Memory` checkbox (`Let Hark remember what it learns about you.`, checked)
       - `Export your data` (`Request` button -> emailed copy)
       - `Delete your account` (`Delete` button)
  7. **Security** (`/settings/security`):
     - `Two-factor authentication` (`Off` -> `/enroll-2fa` TOTP QR + backup codes)
     - `Sessions` (`/settings/security/sessions` 
 `4 active`, device/browser/location/timestamp list with individual `Revoke session` buttons and `Log out everywhere else`)
  8. **Submit Feedback** (`/settings/help/report`) 
 Radio `Bug` / `Other`, `What were you doing, and what happened?`, `Add attachment` (screenshot presign), `Submit`.
  9. **About** (`/settings/help/about`) 
 `Terms of Service`, `Contact Us`, `Privacy Policy`, `Cookie Preferences`.
  10. **Sign Out**

#### Hidden / Feature-Flagged / Org-Gated Settings & App Routes Verified Live
- `/settings/voice` -> redirected to `/settings/system-preferences` on this account (`VoiceSettingsScreen` in `BEbGVaNm.js` includes `"Voice debug panel"` 
 `"Floating panel with live stats and all debug knobs"` linking to `/settings/voice/observability`).
- `/settings/this-mac`, `/settings/devices`, `/settings/sites`, `/settings/api-keys` -> gated/redirected to `/settings` on personal web account (`ThisMacScreen` in `mUoZd1Rt.js`, `DevicesScreen` in `B1Mp2_Lr.js`, `SitesScreen` in `53uG7tOt.js`).
- `/settings/organization` -> rendered `"Organization"` (`OrganizationScreen` in `BTf_jXm0.js`); `/settings/organization/vault` redirected to `/settings`; `/settings/organization/memory` rendered shell.
- `/actions` (`CardsScreen` in `BRxwbjLY.js`), `/docs/realtime` (redirected to `/chat`), `/settings/hark-pro` (redirected to `/settings/billing`).

---

### 2. Home Launch Video Card Interaction (`Show me the Hark launch video in chat to learn how it works`)
- Clicking `Show` on the Home Proactivity card transitioned the Home card state to `"Sent the Hark launch event in your chat"`.
- In `/chat`, it emitted:
  1. A reply-chain action quote bubble (`[Show] me the [speaker] Hark launch video in chat to learn how it ...` + user message `Show me the Hark launch video`).
  2. A Generative UI `rich-content-links` (`data-artifact-card=""`, `data-link-count="1"`, `data-layout="one"`, `data-face="short"`) link card: **`Watch 
 youtube.com`** pointing to `https://www.youtube.com/watch?v=0PSV7e1KawA` (with `/api/img-proxy` YouTube favicon).
- Screenshot: `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_244_shot_1_hark_launch_video_card.png`

---

### 3. Complete React Router Paths (`main-jKM96uv8.js`, 79 Route Entries)
- **Core App**: `/`, `/chat`, `/chat/:messageId`, `/projects`, `/projects/new`, `/project/:projectId`, `/project/:projectId/:messageId`, `/actions`, `/rooms`, `/room/:roomId`, `/room/join/:token`, `/plans`, `/site/:projectId`, `/secret/:token`
- **Auth & Onboarding**: `/set-password`, `/enroll-2fa`, `/choose-account`, `/join-organization`, `/connect`, `/connect/slack`, `/bank-link/oauth`, `/verify-age`, `/verify-card`, `/docs/realtime`
- **Settings (`/settings/*`)**:
  - `profile`, `profile/identity`, `profile/password`, `profile/phone`
  - `voice`, `/settings/voice/observability`
  - `api-keys`, `devices`, `:deviceId`, `this-mac`
  - `/settings/sites`, `:projectId`, `:projectId/domain`, `:projectId/domain/address`
  - `connected-accounts`, `connected-accounts/add-login`, `connected-accounts/logins/:id`, `connected-accounts/api-keys/:service`
  - `connected-cards`, `connected-cards/hark-card`, `connected-cards/hark-card/account`, `connected-cards/hark-card/*`, `connected-cards/add`, `connected-cards/:secretId`
  - `scheduled-tasks`, `scheduled-tasks/:taskId`
  - `billing`, `billing/auto-topup`
  - `security`, `security/sessions`
  - `system-preferences`, `system-preferences/theme`, `system-preferences/language`, `system-preferences/data`
  - `help`, `help/report`, `help/about`
  - `/settings/organization`, `/settings/organization/members`, `/settings/organization/groups`, `/settings/organization/groups/:groupId`, `/settings/organization/memory`, `/settings/organization/memory/proposals/:proposalId`, `/settings/organization/memory/file`, `/settings/organization/vault`, `/settings/organization/vault/new`, `/settings/organization/vault/:keyId`
  - Redirect aliases: `/profile`, `/settings/passwords`, `/settings/hark-pro`, `/settings/soul`, `/soul`

---

### 4. JS Bundle Architecture, Tools, Generative UI, Handoff, Vault, Calls & Mail Contracts

#### Feature Subsystems & Flags (`3p2RF3G2.js`)
- **Metered / Subsystem Feature Enum (`kr`)**: `["message", "browser_session", "research", "voice_live", "voice_ambient", "website_builder", "scheduled_task", "widget", "proactivity", "memory_dream"]`
- **Feature Flags**: `PANELS_ENABLED ("widgets_enabled")`, `PANEL_TEMPLATES ("panel_templates")`, `SECURE_DEVICE_CONNECTION ("secure_device_connection")`, `CARD_REQUEST_FLOW ("card_request_flow")`, `BROWSER_RECORDING_MODE ("browser_recording_mode")`, `AI_DISCLAIMER_EVERYWHERE ("ai_disclaimer_everywhere")`, `IMESSAGE_CHAT_STACK ("imessage_chat_stack")`, `IMESSAGE_LOGIN ("imessage_login")`, `MAC_APP_BANNER ("mac_app_banner")`, `ROOMS ("rooms")`, `TRAINING_CONSENT ("training_consent")`, `WEB_SWITCH_ACCOUNTS ("web_switch_accounts")`, `SITE_HEADER ("site_header")`, `MODEL_FEEDBACK_FORM`, `ASSISTANT_TAB_LABEL ("assistant_tab_label")`

#### Real-time Sync & Message Patch Ops (`Baoh9SVv.js` & `DxPHHuKA.js`)
- **SharedWorker Sync**: `worker-CDPJxlpm.js` calling `/sync/conversation`, `/sync/poll`, `/user/events`, `/messages/history?v=2`
- **Incremental Patch Ops**: `entry_add` (`message` | `window` | `ask`), `message_update`, `tool_add`, `tool_update`, `panel_add`, `panel_update`, `panel_remove`, `window_update`, `ask_update`, `call_plan_update`, `proactive_task_upsert`
- **23 `ld.*` tRPC Client Procedures**: `billing.{autoTopup.get/put/setup, checkout, portal, topupCharge}`, `conversations.{archive, delete, markUnread, markViewed, unarchive, update}`, `feedback.{screenshotPresign, submit}`, `harkCard.status`, `invite.{claim, mine}`, `messages.sendMessage`, `onboarding.prompts`, `organization.people`, `search.messages`, `secrets.{create, screen}`
- **Scheduled/Proactive Silent Marker**: `^)!<NO_MSG>` strips trailing suppression tokens on `scheduled_task` / `proactive_schedule` assistant messages.

#### Tool Call Registry (`DxPHHuKA.js`)
| Backend Tool Name | Client Category (`b` map) | Notes |
|---|---|---|
| `browser`, `browser_task`, `computer`, `order` | `computer` | Live browser/computer window + screenshot stream (`screenshot_key`, `screenshot_url`, `url`, `phases`) |
| `web_search`, `image_search` | `search` | Query pills (`objective` / `query` / `expanded_query` / `q`) |
| `web_fetch` | `fetch` | `browserChain` metadata support |
| `script`, `shell`, `display_file`, `upload_file` | `script` / `shell` | Code/command rendering (`command`, `result`, `browserChain`) |
| `image_generation`, `document` | `image` / `document` | Artifact files (`path`, `s3_key`, `download_url`) |
| `website_coding_agent`, `publish_website` | `coding` | Live Page builder (`prompt`, `projectId`, `/site/:projectId`, `sitePress`) |
| `research`, `run_wide_research`, `run_subagent` | `research` / `wide_research` / `subagent` | Child agent handle & `parentDispatchId` |
| `connector_accounts`, `connector_setup` | `connector_setup` | Inline connector OAuth prompt cards |
| `require_account_credentials`, `require_auth` | `require_account_credentials` | Login / auth domain capture (`auth_domain`, `auth_reason`) |
| `request_secret`, `save_known_card`, `list_secrets` | `request_secret` / `list_secrets` | Encrypted Vault & Saved Cards |
| `setup_login` | `setup_login` | Credential/login onboarding |
| `phone_call`, `call_question` | `call_plan` / `call_question` | Live phone call plan (`to`, `callee`, `goal`, `steps`, `shares`) |
| `text`, `setup_channel`, `claim_survey_offer` | `text_setup` | iMessage/SMS/channel setup |
| `project`, `projects` | `project` | Project creation/linking (`create`, `link`, `assign`, `send`, `notify`) |

#### Generative UI Card & Artifact Contracts (`main-jKM96uv8.js`, `7Dpw6UKg.js`, `B8ALwRON.js`)
- **15 Presentation Kinds (`oS`)**: `text`, `link`, `links`, `table`, `images`, `code`, `summary`, `document`, `text_template`, `order_summary`, `calendar`, `declined`, `image_attachment`, `video_attachment`, `file_attachment`
- **Card `data-testid` / Selectors**: `summary-card`, `summary-reader`, `table-card`, `code-card`, `text-template-card`, `rich-content-links`, `data-agent-activity-window`, `data-card-ornament`, `live-run-pill`, `expanded-aaw-footprint`
- **Interactive Panel/Page Action Protocol (`sitePress`)**: Sandboxed iframe posts `{ type: "hark:press", requestId, artifactId, actionId, itemId?, kind?, clicked? }` -> host dedupes and POSTs `/messages/send` with `{ sitePress }` (12s timeout, 75s for `kind === "agent"`).
- **Home Surface Card Switch (`iU`)**: `widget`, `create_widget`, `proactivity_card`, plus card types `pulse`, `pattern_suggestion`, `task_result`, `rule`, and setup cards `connect_email`, `connect_phone`, `mobile_apps`, `mac_access`.

#### Handoff, Browser Takeover, Vault & Approval Mechanics (`main-jKM96uv8.js`, `3p2RF3G2.js`, `DxPHHuKA.js`, `B8ALwRON.js`)
- **Handoff Pocket & Lens**: Managed via DOM layer attributes (`data-handoff-layer`, `data-handoff-element`, `data-handoff-list`, `data-handoff-card`, `data-handoff-seat`, `data-handoff-backdrop`, `data-handoff-nav-close`, `data-pocket-glass`, `data-pocket-lens`, `data-pocket-face`, `data-pocket-upright`) + a custom **WebGL liquid-glass refraction shader** (`uCenter`, `uExtent`, `uTint`, `LIGHT_DIRECTION`).
- **Handoff Timing Config (`dn` / `$R`)**: `glassFadeSeconds: 0.2`, `chromeLeadSeconds: 0.18`, `otherCardsLeadSeconds: 0.2`, `chromeFadeSeconds: 0.25`, `chromeHiddenBlurPx: 2`, `handoffSeconds: 0.12`, `chromeExitSeconds: 0.18`, `chromeExitLeadSeconds: 0.1`, `navSwapSeconds: 0.2`, `closeUnmountSeconds: 0.6`, `fadeSeconds: 0.18`.
- **Vault, Approval & Takeover `displayHint` / `userInputRequest` Kinds**:
  - `hY = ["secure_screen", "secret_fill_approval", zo, bd]`
  - `payment_challenge` (`Yt`)
  - `device_permission` (calls `ke("devices").answerPermission({conversationId, ...})` with 991s expiry)
  - `mcp_tool_approval` (`approved` / `declined` / `unanswered`)
  - `security_key` (`M`)
  - Secret form kinds (`fR`): `login`, `api_key`, `one_time_code`, `sign_in_link`, `payment_card` (`card_number`), `phone_approval` (`awaiting_external` -> `confirm` / `resend`).
  - Client-side tokenization: Secured by Hark stores secrets/cards in an encrypted vault and only detokenizes on the target retail/site DOM during fill (`secret_fill_approval`).

#### Voice, Calls & Mail Contracts
- **Voice & LiveKit (`Dz8YQyO_.js`, `main-jKM96uv8.js`)**:
  - LiveKit Room multimodal byte streams on topic **`hark.multimodal`** (`name: "multimodal.pb"`, `mimeType: "application/x-protobuf"`, 10 MB limit).
  - Custom AudioWorklet **`/worklets/agent-activity-processor.js`** (`AudioWorkletNode(..., "agent-activity-processor")`), VAD mic gating (`onSpeechStart` ducks agent audio elements to volume `0`, `onSpeechRealStart`, `onSpeechEnd`), and SNR/mic silence diagnostics.
  - Composer mode buttons: `send`, `dictate`, `startVoice`, `endVoice`.
- **Phone Calls (`DxPHHuKA.js`, `Dk5yND_U.js`, `B8ALwRON.js`)**:
  - `phone_call` -> `call_plan` (`waiting`, `calling`, `ended`, `cancelled`, `replaced`, `failed`, with `to`, `callee`, `goal`, `steps[]`, `shares[]`) and `call_question` (`action_required` pill).
- **Mail (`main-jKM96uv8.js`, `THiS4QBL.js`)**:
  - Parabolic arc-flight animation (`Wo` constants: `flight.seconds: 0.48`, `dampingFraction: 0.74`, `arcShare: 0.34`, `arcMaxPx: 320`, `landing.pushPx: 5`, `dampingFraction: 0.55`; DOM attrs `data-mail-away`, `data-mail-dot`, `data-mail-fly-part`, `data-mail-fold`, `data-mail-fade-band`, `data-mail-rides-knock`) that flies an email row from Home into the chat `reply-chain` composer target.

---

### 5. `hark.com` Public Docs & `https://handoff.computer`
- **`https://hark.com/changelog`**, **`https://hark.com/launches`**, **`https://hark.com/news`**, **`https://hark.com/card`**: All return HTTP **404**.
- **`https://handoff.computer/`**: Unrelated third-party website (`Otherwise, LLC`), not Hark's Handoff.
- **Official Hark Docs Read**:
  - **`https://hark.com/using-hark`**: Full architecture FAQ covering Home / Chat / Projects, **Hark Handoff** (cloud computer that signs into sites, buys items, fills forms on behalf of the user), **Panels** (live React/mini-apps inside Home with `Reply` redesign), **Action Buttons** (proactive email/context-driven 1-tap actions like `Pay` / `Cancel`), **Specialties** (memorized multi-step workflows), **Scheduled Tasks**, **Services** (Google Workspace, Microsoft 365, etc.), **Realtime Sky Background** (location, windspeed, cloud cover, particulates, time of day), **Secured by Hark** (encrypted vault + detokenization on target site), and 2027 hardware roadmap.
  - **`https://hark.com/manifesto`**, **`https://hark.com/security`**, **`https://hark.com/pricing`**: Full text captured.

---

### 6. Saved Screenshots
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_244_shot_1_hark_launch_video_card.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_244_shot_2_hark_settings_root.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_252_shot_1_hark_settings_usage_plan.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_252_shot_2_hark_settings_profile.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_252_shot_3_hark_settings_scheduled.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_252_shot_4_hark_settings_wallet_vault.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_252_shot_5_hark_settings_sysprefs.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_252_shot_6_hark_settings_security.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_252_shot_7_hark_settings_about.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_254_shot_1_hark_settings_data_management.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_290_shot_1_hark_plans.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_290_shot_2_hark_settings_thismac.png`
- `/home/anvaya/.gemini/antigravity/brain/2ea56f62-d96a-43c2-a562-d463ba8938f4/browser_sandbox/screenshots/step_290_shot_3_hark_settings_org_vault.png`

4Message from Hark Exact Dimension Measurer (browser)R
COMPLETED / TASK_COMPLETED

Completed the full audit of Hark's Settings/Vault/Calls/Mail/Pages/Panels, the Home launch-video card interaction, all `assets.hark.com` JS bundles & router paths, Handoff/approval/batching mechanics, and `hark.com` / `handoff.computer` documentation.

---