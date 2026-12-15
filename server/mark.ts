// Mark feature contract data, derived strictly from docs/mark-feature-spec.md.
// Plain data module: no side effects, no I/O.

export interface MarkToolEntry {
  name: string;
  category: string;
}

export interface MarkPlan {
  id: string;
  name: string;
  tagline: string;
  priceMonthly: number;
}

export interface MarkContract {
  routes: string[];
  toolRegistry: MarkToolEntry[];
  presentationKinds: string[];
  homeCardKinds: string[];
  handoffTimings: Record<string, number>;
  approvalKinds: {
    displayHint: string[];
    userInputRequest: string[];
    secretFormKinds: string[];
  };
  featureFlags: Record<string, string>;
  meterSubsystems: string[];
  syncPatchOps: string[];
  trpcProcedures: string[];
  plans: MarkPlan[];
  settingsSections: string[];
}

export const MARK_CONTRACT: MarkContract = {
  // Spec section 3: all React Router paths. Relative settings child paths are
  // expanded under /settings (the section header is "Settings (/settings/*)"),
  // and the /settings root itself is included (spec section 1 visible root).
  routes: [
    '/',
    '/chat',
    '/chat/:messageId',
    '/projects',
    '/projects/new',
    '/project/:projectId',
    '/project/:projectId/:messageId',
    '/actions',
    '/rooms',
    '/room/:roomId',
    '/room/join/:token',
    '/plans',
    '/site/:projectId',
    '/secret/:token',
    '/set-password',
    '/enroll-2fa',
    '/choose-account',
    '/join-organization',
    '/connect',
    '/connect/slack',
    '/bank-link/oauth',
    '/verify-age',
    '/verify-card',
    '/docs/realtime',
    '/settings',
    '/settings/profile',
    '/settings/profile/identity',
    '/settings/profile/password',
    '/settings/profile/phone',
    '/settings/voice',
    '/settings/voice/observability',
    '/settings/api-keys',
    '/settings/devices',
    '/settings/devices/:deviceId',
    '/settings/this-mac',
    '/settings/sites',
    '/settings/sites/:projectId',
    '/settings/sites/:projectId/domain',
    '/settings/sites/:projectId/domain/address',
    '/settings/connected-accounts',
    '/settings/connected-accounts/add-login',
    '/settings/connected-accounts/logins/:id',
    '/settings/connected-accounts/api-keys/:service',
    '/settings/connected-cards',
    '/settings/connected-cards/mark-card',
    '/settings/connected-cards/mark-card/account',
    '/settings/connected-cards/mark-card/*',
    '/settings/connected-cards/add',
    '/settings/connected-cards/:secretId',
    '/settings/scheduled-tasks',
    '/settings/scheduled-tasks/:taskId',
    '/settings/billing',
    '/settings/billing/auto-topup',
    '/settings/security',
    '/settings/security/sessions',
    '/settings/system-preferences',
    '/settings/system-preferences/theme',
    '/settings/system-preferences/language',
    '/settings/system-preferences/data',
    '/settings/help',
    '/settings/help/report',
    '/settings/help/about',
    '/settings/organization',
    '/settings/organization/members',
    '/settings/organization/groups',
    '/settings/organization/groups/:groupId',
    '/settings/organization/memory',
    '/settings/organization/memory/proposals/:proposalId',
    '/settings/organization/memory/file',
    '/settings/organization/vault',
    '/settings/organization/vault/new',
    '/settings/organization/vault/:keyId',
    '/profile',
    '/settings/passwords',
    '/settings/mark-pro',
    '/settings/soul',
    '/soul',
  ],
  // Spec section 4 "Tool Call Registry" table, one entry per backend tool;
  // rows whose category cell lists several values keep that combined cell.
  toolRegistry: [
    { name: 'browser', category: 'computer' },
    { name: 'browser_task', category: 'computer' },
    { name: 'computer', category: 'computer' },
    { name: 'order', category: 'computer' },
    { name: 'web_search', category: 'search' },
    { name: 'image_search', category: 'search' },
    { name: 'web_fetch', category: 'fetch' },
    { name: 'script', category: 'script / shell' },
    { name: 'shell', category: 'script / shell' },
    { name: 'display_file', category: 'script / shell' },
    { name: 'upload_file', category: 'script / shell' },
    { name: 'image_generation', category: 'image / document' },
    { name: 'document', category: 'image / document' },
    { name: 'website_coding_agent', category: 'coding' },
    { name: 'publish_website', category: 'coding' },
    { name: 'research', category: 'research / wide_research / subagent' },
    { name: 'run_wide_research', category: 'research / wide_research / subagent' },
    { name: 'run_subagent', category: 'research / wide_research / subagent' },
    { name: 'connector_accounts', category: 'connector_setup' },
    { name: 'connector_setup', category: 'connector_setup' },
    { name: 'require_account_credentials', category: 'require_account_credentials' },
    { name: 'require_auth', category: 'require_account_credentials' },
    { name: 'request_secret', category: 'request_secret / list_secrets' },
    { name: 'save_known_card', category: 'request_secret / list_secrets' },
    { name: 'list_secrets', category: 'request_secret / list_secrets' },
    { name: 'setup_login', category: 'setup_login' },
    { name: 'phone_call', category: 'call_plan / call_question' },
    { name: 'call_question', category: 'call_plan / call_question' },
    { name: 'text', category: 'text_setup' },
    { name: 'setup_channel', category: 'text_setup' },
    { name: 'claim_survey_offer', category: 'text_setup' },
    { name: 'project', category: 'project' },
    { name: 'projects', category: 'project' },
  ],
  // Spec section 4: the 15 Presentation Kinds (oS), in spec order.
  presentationKinds: [
    'text',
    'link',
    'links',
    'table',
    'images',
    'code',
    'summary',
    'document',
    'text_template',
    'order_summary',
    'calendar',
    'declined',
    'image_attachment',
    'video_attachment',
    'file_attachment',
  ],
  // Spec section 4 Home Surface Card Switch (iU) plus its card/setup types.
  homeCardKinds: [
    'widget',
    'create_widget',
    'proactivity_card',
    'pulse',
    'pattern_suggestion',
    'task_result',
    'rule',
    'connect_email',
    'connect_phone',
    'mobile_apps',
    'mac_access',
  ],
  // Spec section 4 Handoff Timing Config (dn / $R), verbatim.
  handoffTimings: {
    glassFadeSeconds: 0.2,
    chromeLeadSeconds: 0.18,
    otherCardsLeadSeconds: 0.2,
    chromeFadeSeconds: 0.25,
    chromeHiddenBlurPx: 2,
    handoffSeconds: 0.12,
    chromeExitSeconds: 0.18,
    chromeExitLeadSeconds: 0.1,
    navSwapSeconds: 0.2,
    closeUnmountSeconds: 0.6,
    fadeSeconds: 0.18,
  },
  // Spec section 4 Vault/Approval kinds. The spec writes the hY displayHint
  // array as ["secure_screen", "secret_fill_approval", zo, bd]; zo/bd are
  // unresolved bundle variables with no string value in the spec, so they
  // are omitted rather than invented. Secret form kinds are the fR list.
  approvalKinds: {
    displayHint: ['secure_screen', 'secret_fill_approval'],
    userInputRequest: [
      'payment_challenge',
      'device_permission',
      'mcp_tool_approval',
      'security_key',
    ],
    secretFormKinds: [
      'login',
      'api_key',
      'one_time_code',
      'sign_in_link',
      'payment_card',
      'phone_approval',
    ],
  },
  // Spec section 4 Feature Flags. The spec gives no parenthesised string
  // value for MODEL_FEEDBACK_FORM, so its value is the empty string rather
  // than an invented flag name.
  featureFlags: {
    PANELS_ENABLED: 'widgets_enabled',
    PANEL_TEMPLATES: 'panel_templates',
    SECURE_DEVICE_CONNECTION: 'secure_device_connection',
    CARD_REQUEST_FLOW: 'card_request_flow',
    BROWSER_RECORDING_MODE: 'browser_recording_mode',
    AI_DISCLAIMER_EVERYWHERE: 'ai_disclaimer_everywhere',
    IMESSAGE_CHAT_STACK: 'imessage_chat_stack',
    IMESSAGE_LOGIN: 'imessage_login',
    MAC_APP_BANNER: 'mac_app_banner',
    ROOMS: 'rooms',
    TRAINING_CONSENT: 'training_consent',
    WEB_SWITCH_ACCOUNTS: 'web_switch_accounts',
    SITE_HEADER: 'site_header',
    MODEL_FEEDBACK_FORM: '',
    ASSISTANT_TAB_LABEL: 'assistant_tab_label',
  },
  // Spec section 4 Metered / Subsystem Feature Enum (kr), verbatim.
  meterSubsystems: [
    'message',
    'browser_session',
    'research',
    'voice_live',
    'voice_ambient',
    'website_builder',
    'scheduled_task',
    'widget',
    'proactivity',
    'memory_dream',
  ],
  // Spec section 4 Incremental Patch Ops, verbatim (entry_add sub-kinds
  // message/window/ask are subtypes of the single entry_add op).
  syncPatchOps: [
    'entry_add',
    'message_update',
    'tool_add',
    'tool_update',
    'panel_add',
    'panel_update',
    'panel_remove',
    'window_update',
    'ask_update',
    'call_plan_update',
    'proactive_task_upsert',
  ],
  // Spec section 4: the 23 ld.* tRPC Client Procedures, fully expanded.
  trpcProcedures: [
    'billing.autoTopup.get',
    'billing.autoTopup.put',
    'billing.autoTopup.setup',
    'billing.checkout',
    'billing.portal',
    'billing.topupCharge',
    'conversations.archive',
    'conversations.delete',
    'conversations.markUnread',
    'conversations.markViewed',
    'conversations.unarchive',
    'conversations.update',
    'feedback.screenshotPresign',
    'feedback.submit',
    'markCard.status',
    'invite.claim',
    'invite.mine',
    'messages.sendMessage',
    'onboarding.prompts',
    'organization.people',
    'search.messages',
    'secrets.create',
    'secrets.screen',
  ],
  // Spec section 1 Plans. The $20/$100 bullets are truncated in the spec
  // (name fragment "mark pro", tagline fragment "more usage"); ids use the
  // spec's tier enums ["free", "pro", "scale", "pro4"] in order.
  plans: [
    {
      id: 'free',
      name: 'mark pro',
      tagline: 'Free to use. Never see ads. Do it all.',
      priceMonthly: 0,
    },
    { id: 'pro', name: 'mark pro', tagline: 'more usage', priceMonthly: 20 },
    { id: 'scale', name: 'mark pro', tagline: 'more usage', priceMonthly: 100 },
  ],
  // Spec section 1 top-level settings sections, in order.
  settingsSections: [
    'Usage and plan',
    'Profile',
    'Scheduled tasks',
    'Connections',
    'Wallet',
    'System Preferences',
    'Security',
    'Submit Feedback',
    'About',
    'Sign Out',
  ],
};

export function getMarkRoutes(): string[] {
  return MARK_CONTRACT.routes;
}

export function getMarkToolsByCategory(category: string): MarkToolEntry[] {
  return MARK_CONTRACT.toolRegistry.filter((tool) => tool.category === category);
}

export function getMarkFlagNames(): string[] {
  return Object.keys(MARK_CONTRACT.featureFlags);
}
