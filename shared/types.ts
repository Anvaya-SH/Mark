export type ThemePreference = 'auto' | 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';
export type WallpaperMode = 'mountain' | 'twilight' | 'sky' | 'sky-night';

export type MessageRole = 'user' | 'assistant' | 'system';

export interface BrandRef {
  name: string;
  domain?: string;
  mark?: string;
}

export interface AttachmentItem {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  kind: 'image' | 'file' | 'audio';
}

export interface ProductGridRow {
  photo?: string;
  mark?: string;
  name: string;
  subtitle?: string;
  price?: string;
  rating?: string;
  href?: string;
  host?: string;
  badge?: string;
  facts?: Record<string, string>;
}

export interface TableColumn {
  key: string;
  label: string;
  align?: 'left' | 'right';
}

export interface StructuredTablePresentation {
  title?: string;
  subtitle?: string;
  kind?: 'table' | 'products' | 'hotels' | 'cars' | 'places' | 'dishes' | 'options' | 'flights';
  columns: TableColumn[];
  rows: Array<Record<string, string> & { href?: string }>;
  url?: string;
}

export interface TablePresentation {
  title?: string;
  subtitle?: string;
  kind?: 'table' | 'products' | 'hotels' | 'cars' | 'places' | 'dishes' | 'options' | 'flights';
  headers: string[];
  rows: (string | { text: string; url?: string; mark?: string })[][];
  marks?: Record<string, string>;
  url?: string;
}

export interface FlightLeg {
  airline: string;
  carrierCode: string;
  flightNumber: string;
  from: string;
  to: string;
  departTime: string;
  arriveTime: string;
  duration: string;
  stops: string;
  price?: string;
  cabin?: string;
  date?: string;
  href?: string;
}

export interface CalendarEventData {
  id?: string;
  title: string;
  startIso: string;
  endIso?: string;
  location?: string;
  description?: string;
  attendees?: string[];
  url?: string;
  calendarName?: string;
}

export interface OrderItem {
  quantity: number;
  name: string;
  description?: string;
  price: string;
  imageUrl?: string;
  site?: string;
}

export interface OrderSummaryData {
  merchant: string;
  site?: string;
  logo?: string;
  destination?: string;
  orderNumber?: string;
  status?: 'pending' | 'approved' | 'paid' | 'cancelled';
  items: OrderItem[];
  lines: { label: string; amount: string }[];
  total: { label: string; figure: string };
  payment?: {
    markCard?: { last4: string; brand: string };
    merchantSavedCard?: { last4: string; brand: string };
  };
  cancelled?: boolean;
}

export interface ChoiceOption {
  label: string;
  detail?: string;
}

export interface ChoiceQuestion {
  question: string;
  choices: ChoiceOption[];
  multi_select?: boolean;
  other?: { label: string };
}

export interface ChoicesData {
  prompt?: string;
  questions: ChoiceQuestion[];
  state: 'open' | 'answered' | 'closed';
  answers?: Record<number, string[]>;
}

export interface CallTranscriptLine {
  id: string;
  speaker: 'mark' | 'callee';
  text: string;
  final: boolean;
  atMs: number;
}

export interface CallPlanData {
  id: string;
  callee: string;
  phoneNumber?: string;
  goal: string;
  phase: 'planned' | 'ringing' | 'connected' | 'completed' | 'ended';
  durationMs?: number;
  summary?: string;
  hasRecording?: boolean;
  transcript: CallTranscriptLine[];
}

export interface ActionItemEntry {
  id: string;
  title: string;
  due?: string;
  done: boolean;
  source?: string;
}

export interface SiteCommentThread {
  id: string;
  author: string;
  text: string;
  section?: string;
  createdAt: string;
}

export interface SiteReference {
  projectId: string;
  url: string;
  title?: string;
  subtitle?: string;
  previewImage?: string;
  commentsCount?: number;
}

/** Checkpoint-safe step tools; must stay in sync with ALLOWED_STEP_TOOLS in server/taskRuns.ts. */
export const TOOL_RUN_TOOLS = ['web_search', 'browse_page', 'terminal', 'generate_widget', 'create_page', 'memory', 'call', 'calendar', 'connector'] as const;
export type ToolRunTool = (typeof TOOL_RUN_TOOLS)[number];

export interface ToolRunStep {
  id: string;
  tool: ToolRunTool;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  output?: string;
  durationMs?: number;
}

export interface LiveRunState {
  active: boolean;
  narrative: string;
  steps: ToolRunStep[];
}

export interface ConversationSnapshot {
  conversationId: string;
  messages: ChatMessage[];
  liveRun: LiveRunState;
  taskRuns: TaskRun[];
}

/** Long-horizon task run started from the composer with mode:'task'. */
export type TaskRunStatus = 'running' | 'stopping' | 'completed' | 'failed' | 'interrupted' | 'cancelled';

export interface TaskRun {
  id: string;
  conversationId: string;
  status: TaskRunStatus;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  userMessageId: string;
  messageId?: string;
  steps?: ToolRunStep[];
  error?: string;
  resumedFrom?: string;
  /** Learned workflow this run was started from, when executed via /learn. */
  workflowId?: string;
  workflowName?: string;
  /** Core failure code for an incomplete turn. */
  code?: string;
  /** Bounded, scrubbed model text from an incomplete turn. */
  partialText?: string;
  /** A tool may have run without a confirmed external result. */
  executedToolOutcomeUnknown?: boolean;
}

export type SendMessageMode = 'chat' | 'task';

export interface LinkUnfurl {
  url: string;
  title?: string;
  description?: string;
  image?: string;
  favicon?: string;
  siteName?: string;
  domain: string;
}

export interface MetricTileItem {
  label: string;
  value: string;
  delta?: string;
  trend?: 'up' | 'down' | 'neutral';
  detail?: string;
}

export interface TimelineEntry {
  time: string;
  title: string;
  detail?: string;
  status?: 'done' | 'active' | 'pending';
}

export interface ChartSeriesPoint {
  label: string;
  value: number;
  displayValue?: string;
  hint?: string;
}


export interface QuizQuestionData {
  question: string;
  options: string[];
  answer: number;
  explanation?: string;
}
export interface ItineraryDayData {
  day: string;
  date?: string;
  title?: string;
  items: { time?: string; title: string; detail?: string }[];
}
export interface KanbanColumnData {
  id: string;
  title: string;
  cards: { id?: string; title: string; tag?: string }[];
}
export interface OutlineNodeData {
  title: string;
  children?: OutlineNodeData[];
}
export interface GenAiFormFieldData {
  name: string;
  label: string;
  type?: 'text' | 'email' | 'number' | 'date' | 'select' | 'textarea';
  options?: string[];
  placeholder?: string;
  required?: boolean;
}

export interface MessagePresentation {
  kind:
    | 'text'
    | 'product_grid'
    | 'product_list'
    | 'table'
    | 'flight_list'
    | 'calendar'
    | 'code'
    | 'summary'
    | 'document'
    | 'metrics'
    | 'timeline'
    | 'chart'
    | 'checklist'
    | 'text_template'
    | 'order_summary'
    | 'choices'
    | 'action_items'
    | 'call_plan'
    | 'links'
    | 'images'
    | 'website_hero'
    | 'site_comments'
    | 'connect_connector'
    | 'declined'
    | 'quiz'
    | 'itinerary'
    | 'pros_cons'
    | 'faq'
    | 'kanban'
    | 'steps'
    | 'countdown'
    | 'poll'
    | 'rating'
    | 'form'
    | 'places'
    | 'playlist'
    | 'video'
    | 'diff'
    | 'quote'
    | 'outline';
  url?: string;
  title?: string;
  subtitle?: string;
  docType?: 'brief' | 'report' | 'spec' | 'note' | 'summary';
  intro?: string;
  origin?: string;
  markdown?: string;
  source?: string;
  language?: string;
  body?: string;
  metrics?: MetricTileItem[];
  timeline?: TimelineEntry[];
  chart?: {
    kind?: 'bar' | 'line';
    unit?: string;
    points: ChartSeriesPoint[];
  };
  table?: TablePresentation | StructuredTablePresentation;
  products?: ProductGridRow[];
  flights?: FlightLeg[];
  event?: CalendarEventData;
  order?: OrderSummaryData;
  choices?: ChoicesData;
  actionItems?: ActionItemEntry[];
  callPlan?: CallPlanData;
  links?: LinkUnfurl[];
  images?: { url: string; alt: string; title?: string }[];
  site?: SiteReference;
  siteComments?: { projectId: string; threads: SiteCommentThread[] };
  connector?: { id: string; name: string; domain?: string; reason: string; connected?: boolean };
  declined?: { reason?: string; messageIds: string[] };
  quiz?: { title?: string; questions: QuizQuestionData[] };
  itinerary?: { title?: string; destination?: string; days: ItineraryDayData[] };
  prosCons?: { title?: string; pros: string[]; cons: string[]; verdict?: string };
  faq?: { title?: string; items: { q: string; a: string }[] };
  kanban?: { title?: string; columns: KanbanColumnData[] };
  steps?: { title?: string; steps: { title: string; detail?: string; minutes?: number }[] };
  countdown?: { title?: string; targetAt: string; note?: string };
  poll?: { question: string; options: { label: string; votes?: number }[] };
  rating?: { question: string; max?: number };
  form?: { title?: string; fields: GenAiFormFieldData[]; submitLabel?: string };
  places?: { title?: string; places: { name: string; detail?: string; url?: string; rating?: string }[] };
  playlist?: { title?: string; tracks: { title: string; artist?: string; duration?: string; url?: string }[] };
  video?: { title?: string; url: string };
  diff?: { title?: string; lines: { type: 'add' | 'del' | 'ctx'; text: string }[] };
  quote?: { text: string; author?: string; source?: string };
  outline?: { title?: string; nodes: OutlineNodeData[] };
  ornament?: { badge?: string; scheduledTaskId?: string; scheduledTaskName?: string };
  ctaButton?: { label: string; brand?: string; actionPrompt?: string; connectConnectorId?: string };
  triggeredChip?: { verb: string; text: string; brand?: string };
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  createdAt: string;
  updatedAt?: string;
  replyToMessageId?: string;
  attachments?: AttachmentItem[];
  presentation?: MessagePresentation;
  toolRuns?: ToolRunStep[];
  readAt?: string;
  isOnboarding?: boolean;
  kindTag?: 'collection' | 'guided' | 'receipt' | 'standard';
  prompts?: string[];
  metadata?: Record<string, unknown>;
}

export interface ProactivityCardPayload {
  action: string; // Badge verb like "Fix", "Show", "Review", "Connect"
  sentence: string;
  task: string;
  reason: string;
  matter: string;
  brand?: BrandRef;
  buttons: (
    | { type: 'open_url'; label: string; url: string }
    | { type: 'task'; label: string; sentence: string; task: string; working?: { action: string; sentence: string }; done?: { action: string; sentence: string } }
    | { type: 'prompt'; label: string; prompt: string }
  )[];
  working?: { action: string; sentence: string };
  done?: { action: string; sentence: string };
}

export interface WidgetPresentation {
  requiredRuntimeVersion: string;
  app?: boolean;
  body: string; // JSX/TSX expression returned by MarkRemoteWidget
  ownTopLine?: boolean;
  foldExempt?: boolean;
  openAtStart?: boolean;
  siteOrigin?: string;
  header: {
    title?: string;
    iconPath?: string;
    attributions?: Array<{ brand: string; iconUrl?: string } | { symbol: string }>;
  };
  actions: Array<{
    id: string;
    label: string;
    placement?: 'footer' | 'header';
    url?: string;
    prompt?: string;
  }>;
  fallback: {
    title: string;
    text: string;
  };
  initialState?: Record<string, unknown>;
  widgetState?: Record<string, unknown>;
}

export interface HomeCard {
  id: string;
  kind: 'proactivity_card' | 'widget' | 'create_widget';
  placement: { order: number; group: string | null; dismissible: boolean };
  payload?: ProactivityCardPayload | Record<string, unknown>;
  presentation?: WidgetPresentation;
  taskState?: 'idle' | 'working' | 'done';
  createdAt: string;
  updatedAt: string;
  conversationId?: string;
  messageId?: string;
}

export interface WeatherCardState {
  kind: 'weather';
  place: string;
  tempC: number;
  condition: string;
  feelsLikeC: number;
  sunsetTime: string;
  isApproximate: boolean;
  lat: number;
  lon: number;
  code: number;
  humidity?: number;
  windKmh?: number;
}

export interface HomeCardsResponse {
  cards: HomeCard[];
  weather: WeatherCardState;
  createExamples: {
    title: string;
    examples: { text: string; icons: string[] }[];
  };
}

export interface ProjectItem {
  id: string;
  title: string;
  description?: string;
  rootPath?: string;
  locked: boolean;
  shared: boolean;
  shareUrl?: string;
  conversationId: string;
  pageHtml?: string;
  pageMarkdown?: string;
  pageTitle?: string;
  updatedAt: string;
  createdAt: string;
  comments: SiteCommentThread[];
}

export interface ScheduledTaskItem {
  id: string;
  name: string;
  prompt: string;
  scheduleDescribe: string;
  cronOrInterval: string;
  enabled: boolean;
  lastRunAt?: string;
  nextRunAt: string;
  runs: {
    id: string;
    ranAt: string;
    status: 'ok' | 'error';
    summary: string;
    messageId?: string;
  }[];
}

export interface ConnectorItem {
  id: string;
  name: string;
  category: 'Workspace' | 'Developer' | 'Communication' | 'Lifestyle' | 'Finance' | 'Media' | 'AI';
  description: string;
  domain: string;
  color: string;
  connected: boolean;
  accountLabel?: string;
  capabilities: string[];
  configFields?: { key: string; label: string; secret?: boolean; value?: string }[];
}

export type MemoryKind =
  | 'identity'
  | 'preference'
  | 'fact'
  | 'project'
  | 'contact'
  | 'routine'
  | 'reminder'
  | 'goal';

export interface MemoryItem {
  id: string;
  content: string;
  scope: 'personal' | 'preferences' | 'projects' | 'organization';
  status: 'accepted' | 'pending' | 'rejected';
  source: string;
  sourceType?: 'conversation' | 'daily-digest' | 'workspace' | 'manual';
  extractedDate?: string;
  confidence?: number;
  createdAt: string;
  /** Semantic category used for intent-aware retrieval. */
  kind?: MemoryKind;
  /** Stable key so a newer mention supersedes an older one (e.g. "pref:theme"). */
  subjectKey?: string;
  /** 0..1 salience used to rank retrieval. */
  importance?: number;
  /** Pinned memories are always injected into the agent context. */
  pinned?: boolean;
  accessCount?: number;
  lastAccessedAt?: string;
  /** Last time this fact was reinforced by user activity. */
  lastSeenAt?: string;
  sourceConversationId?: string;
  sourceMessageId?: string;
  tags?: string[];
  updatedAt?: string;
}

export interface WalletCardData {
  id: string;
  last4: string;
  holderName: string;
  brand: string;
  balanceCents: number;
  monthlyLimitCents: number;
  perTxnLimitCents: number;
  cashbackRate: number;
  rewardsCents: number;
  isDefault: boolean;
  frozen: boolean;
  autoReload: boolean;
  transactions: {
    id: string;
    merchant: string;
    domain?: string;
    amountCents: number;
    status: 'settled' | 'pending' | 'declined';
    date: string;
    cashbackCents: number;
  }[];
}

export interface BillingSummary {
  // 'free'/'pro4' are the Mark plan ids server/usageMeter.ts meters against
  // (multipliers 1x/2x/10x/20x on the 1000-credit base); 'pro' is the legacy
  // UI tier name kept for stored rows. Stored rows are string passthrough
  // (PATCH /api/billing spreads the patch with no runtime parse), so the
  // unions stay open to any future plan/multiplier string; the listed
  // literals remain for autocomplete.
  plan: 'free' | 'pro' | 'pro2' | 'pro3' | 'pro4' | (string & {});
  planLabel: string;
  multiplier: '1x' | '2x' | '10x' | '20x' | (string & {});
  usagePercent: number;
  usedCredits: number;
  totalCredits: number;
  resetsInDays: number;
  resetsInHours: number;
  autoTopup: boolean;
  priceMonthly: number;
  /** Own-API usage is not plan-metered: no credit cap, no reset (∞). */
  unlimited?: boolean;
}

export type ComputerUseMode = 'microvm' | 'browser-cdp' | 'host';

export interface CustomProviderConfig {
  name?: string;
  slug?: string;
  baseUrl?: string;
  /** Env var name holding the key in Mark config (~/.mark/.env). The secret itself is never stored here. */
  keyEnv?: string;
  model?: string;
}

export const TOKENHARBOR_PROVIDER_PRESET: Required<CustomProviderConfig> = {
  name: 'TokenHarbor',
  slug: 'tokenharbor',
  baseUrl: 'https://tokenharbor.ai/v1',
  keyEnv: 'MARK_CUSTOM_TOKENHARBOR_AI_A6EC2F6B_API_KEY',
  model: 'deepseek-v4-flash:free',
};

export interface UserPreferences {
  name: string;
  preferredHonorific: string;
  email: string;
  phone: string;
  avatarText: string;
  location: string;
  lat: number;
  lon: number;
  theme: ThemePreference;
  wallpaperMode: WallpaperMode;
  grainOverlay?: boolean;
  skySimHour: number | null; // null = live clock
  skySimWmoCode: number | null; // null = live weather
  skySimCloud: number | null;
  soulPrompt: string;
  activeProvider: 'mark-core' | 'built-in' | 'openai' | 'anthropic' | 'gemini' | 'custom';
  activeModel: string;
  customProvider?: CustomProviderConfig;
  liveModel?: string;
  apiKeys: {
    openai?: string;
    anthropic?: string;
    gemini?: string;
    groq?: string;
    custom?: string;
  };
  projectLockPin?: string;
  hostControlAllowed?: boolean;
  /** Codex-style full access: materializes to host control + host mode (see db.updatePreferences). */
  fullAccess?: boolean;
  computerUseMode?: ComputerUseMode;
  browserEngine?: 'mark' | 'chromium-cdp';
  connectedBrowserCdpUrl?: string;
  dailyMemoryAutoExtract?: boolean;
  lastDailyMemoryAt?: number;
  selectedProjectRootDefault?: string;
  markFlags?: Record<string, boolean>;
}

export interface MarkCoreStatus {
  engine: 'mark-core';
  vendor: 'Anvaya.sh';
  available: boolean;
  headless: boolean;
  ready?: boolean;
  warming?: boolean;
  version?: string;
  pythonPath?: string;
  activeModel?: string;
  toolsCount?: number;
  error?: string;
}

export interface FsDirEntry {
  name: string;
  path: string;
  hasChildren?: boolean;
}

export interface FsListDirsResponse {
  path: string;
  parentPath: string | null;
  dirs: FsDirEntry[];
}

export interface DailyMemoryExtractResult {
  ok: boolean;
  date: string;
  extractedCount: number;
  memories: MemoryItem[];
  summary?: string;
}

export interface MicroVmStatus {
  imageReady: boolean;
  running: boolean;
  containerId?: string;
  containerName: string;
  vncPort: number;
  noVncUrl: string;
  cdpPort: number;
  cdpUrl: string;
  uptime?: number;
  browserUrl?: string;
  lastScreenshotBase64?: string;
  error?: string;
}

export interface MicroVmScreenshot {
  base64Png: string;
  width: number;
  height: number;
}

export interface MicroVmExecResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  active?: boolean;
}

export interface BrowserStatus {
  verificationRequired?: boolean;
  connected: boolean;
  cdpUrl: string;
  mode: 'microvm' | 'browser-cdp' | 'zen-bridge' | 'mark-firefox';
  browserVersion?: string;
  tabs: BrowserTabInfo[];
  error?: string;
}

export interface BrowserActionPayload {
  action:
    | 'list_tabs'
    | 'open_tab'
    | 'navigate'
    | 'click_selector'
    | 'fill_selector'
    | 'press_key'
    | 'scroll'
    | 'extract_page_summary'
    | 'aria_snapshot'
    | 'hover_selector'
    | 'wait_for_selector'
    | 'sync_from_zen'
    | 'cursor_click'
    | 'cursor_type'
    | 'screenshot';
  tabId?: string;
  x?: number;
  y?: number;
  url?: string;
  selector?: string;
  text?: string;
  key?: string;
  deltaY?: number;
  engine?: 'mark' | 'chromium-cdp' | 'mark-firefox' | 'zen' | 'microvm';
}

export interface BrowserActionResult {
  verificationRequired?: boolean;
  ok: boolean;
  action: string;
  summary?: string;
  url?: string;
  title?: string;
  tabs?: BrowserTabInfo[];
  screenshotBase64?: string;
  data?: unknown;
  error?: string;
}

export interface AgentBrowserStatus extends BrowserStatus {
  /** True while the agent (or user) has recently been driving this browser. */
  active: boolean;
  lastActivityAt?: string | null;
  lastSource?: string | null;
  lastAction?: string | null;
  zenSyncedCookies?: number;
}

export interface AgentBrowserPreview {
  tabs?: BrowserTabInfo[];
  tabId?: string;
  verificationRequired?: boolean;
  connected: boolean;
  active: boolean;
  cdpUrl: string;
  url?: string;
  title?: string;
  viewport?: { width: number; height: number };
  screenshotBase64?: string | null;
  cursor?: { x: number; y: number; width: number; height: number };
  /** Epoch ms of the last physical cursor press — previews pulse on change. */
  cursorPressedAt?: number | null;
  capturedAt?: string;
  lastActivityAt?: string | null;
  lastSource?: string | null;
  lastAction?: string | null;
  error?: string;
}

export type AgentBrowserInput = {
  tabId?: string;
  kind: 'click' | 'dblclick' | 'mouse_move' | 'wheel' | 'key' | 'text' | 'insert_text' | 'history' | 'reload' | 'cursor_click' | 'cursor_type';
  x?: number;
  y?: number;
  deltaY?: number;
  clickCount?: number;
  key?: string;
  text?: string;
  delta?: number;
  modifiers?: number;
};

export interface ComputerUseActionPayload {
  mode?: ComputerUseMode;
  action:
    | 'screenshot'
    | 'ocr_screen'
    | 'click'
    | 'double_click'
    | 'move'
    | 'type'
    | 'key'
    | 'scroll'
    | 'focus_window'
    | 'focus_workspace'
    | 'close_window'
    | 'launch_app'
    | 'active_window'
    | 'list_windows'
    | 'list_workspaces'
    | 'browser_action';
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  query?: string;
  workspace?: string;
  region?: { x: number; y: number; width: number; height: number };
  deltaY?: number;
  windowTitle?: string;
  appCommand?: string;
  browser?: BrowserActionPayload;
}

export interface ComputerUseActionResult {
  ok: boolean;
  mode: ComputerUseMode;
  action: string;
  allowed: boolean;
  summary?: string;
  screenshotBase64?: string;
  data?: unknown;
  error?: string;
}

export interface ComputerUseStatus {
  activeMode: ComputerUseMode;
  hostControlAllowed: boolean;
  aborted: boolean;
  microvm: MicroVmStatus;
  browser: BrowserStatus;
  zenBridge?: ZenBridgeStatus;
  hostToolsAvailable?: {
    niri?: boolean;
    grim: boolean;
    hyprctl: boolean;
    ydotool: boolean;
    wtype: boolean;
    wlCopy?: boolean;
    tesseract?: boolean;
    bwrap?: boolean;
    secretTool?: boolean;
    zenBrowser?: boolean;
  };
}

export interface ZenBridgeStatus {
  connected: boolean;
  extensionInstalledHint: boolean;
  nativeHostManifestInstalled: boolean;
  nativeHostManifestPath: string;
  extensionDir: string;
  socketPath: string;
  zenInstalled: boolean;
  zenProfilesFound: string[];
  activeTabs: BrowserTabInfo[];
  lastSeenAt?: number;
  syncedCookiesCount: number;
  lastSyncAt?: number;
}

export interface ComputerUseLogEntry {
  id: string;
  mode: ComputerUseMode | string;
  action: string;
  detailJson?: string;
  allowed: boolean;
  ok: boolean;
  resultSummary?: string;
  createdAt: number;
}

export interface TranscribeAudioResult {
  ok: boolean;
  text: string;
  provider?: string;
  model?: string;
  error?: string;
}

export interface LiveSessionConfig {
  hasGeminiKey: boolean;
  geminiApiKey?: string;
  liveModel: string;
  wsEndpoint: string;
  hasGroqKey: boolean;
}

export interface LiveVoiceTurnResult {
  ok: boolean;
  reply: string;
  conversationId: string;
  userMessage?: ChatMessage;
  assistantMessage?: ChatMessage;
  error?: string;
}

export type ApprovalDisplayHint = 'secure_screen' | 'secret_fill_approval';

export type ApprovalKind =
  | 'payment_challenge'
  | 'device_permission'
  | 'mcp_tool_approval'
  | 'security_key'
  | 'phone_approval'
  | 'secret_fill_approval';

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalRequestItem {
  id: string;
  kind: ApprovalKind;
  displayHint?: ApprovalDisplayHint;
  title: string;
  description: string;
  domain?: string;
  secretId?: string;
  toolName?: string;
  metadata?: Record<string, unknown>;
  status: ApprovalStatus;
  expiresAt?: number;
  resolvedAt?: number;
  createdAt: number;
}

export interface HandoffAction {
  type:
    | 'navigate'
    | 'fill'
    | 'fill_vault_secret'
    | 'click'
    | 'press'
    | 'scroll'
    | 'wait'
    | 'extract'
    | 'screenshot'
    | 'pause_for_approval';
  url?: string;
  selector?: string;
  value?: string;
  key?: string;
  deltaY?: number;
  ms?: number;
  label?: string;
  secretId?: string;
  approvalKind?: ApprovalKind;
  note?: string;
}

export interface HandoffBatchRequest {
  target?: 'microvm' | 'browser-cdp';
  cdpUrl?: string;
  goal?: string;
  specialtyId?: string;
  approvalId?: string;
  saveAsSpecialtyName?: string;
  saveAsSpecialtyDescription?: string;
  actions: HandoffAction[];
}

export interface HandoffBatchStepResult {
  index: number;
  type: HandoffAction['type'];
  ok: boolean;
  detail?: string;
  durationMs: number;
  error?: string;
}

export interface HandoffBatchResult {
  id: string;
  ok: boolean;
  target: 'microvm' | 'browser-cdp';
  durationMs: number;
  batchesSaved?: number;
  steps: HandoffBatchStepResult[];
  url?: string;
  title?: string;
  domSummary?: string;
  screenshotBase64?: string;
  needsApproval?: boolean;
  approvalId?: string;
  blockedReason?: string;
  error?: string;
  specialtySaved?: SpecialtyItem;
  createdAt: number;
}

export interface ParallelHandoffTarget {
  name?: string;
  target?: 'microvm' | 'browser-cdp';
  cdpUrl?: string;
  goal?: string;
  specialtyId?: string;
  approvalId?: string;
  actions: HandoffAction[];
}

export interface ParallelHandoffRequest {
  targets: ParallelHandoffTarget[];
}

export interface ParallelHandoffResult {
  id: string;
  ok: boolean;
  durationMs: number;
  concurrency: number;
  results: Array<HandoffBatchResult & { name?: string }>;
}

export interface WideResearchTopicResult {
  topic: string;
  domain?: string;
  title?: string;
  url?: string;
  summary: string;
  keyPoints: string[];
  status: 'ok' | 'fallback';
}

export interface WideResearchResult {
  id: string;
  query: string;
  topics: string[];
  durationMs: number;
  results: WideResearchTopicResult[];
  presentation: MessagePresentation;
}

export interface MemoryDreamResult {
  id: string;
  consolidatedCount: number;
  candidatesCreated: number;
  proactivityCardId?: string;
  summary: string;
  ranAt: string;
}

export interface MailMessageItem {
  id: string;
  threadId: string;
  from: string;
  to: string[];
  subject: string;
  body: string;
  status: 'draft' | 'dispatched' | 'received';
  domain?: string;
  createdAt: number;
  sentAt?: number;
}

export interface PhoneCallRecord {
  id: string;
  targetName: string;
  phoneNumber?: string;
  purpose: string;
  status: 'ringing' | 'active' | 'ended';
  approvalId?: string;
  transcript: Array<{ speaker: string; text: string; at: string }>;
  createdAt: number;
  endedAt?: number;
}

export interface VaultSecretItem {
  id: string;
  handle?: string;
  label: string;
  domain?: string;
  kind: 'login' | 'api_key' | 'payment_card';
  maskedValue: string;
  maskedLoginId?: string;
  hasLoginId?: boolean;
  hasTotp?: boolean;
  keyStorage?: 'keychain' | 'file' | 'env';
  approved?: boolean;
  createdAt: number;
  lastUsedAt?: number;
}

export interface SpecialtyItem {
  id: string;
  name: string;
  description: string;
  steps: string[];
  triggerPattern?: string;
  createdAt: number;
}

export interface HandoffRunEntry {
  id: string;
  target: string;
  goal?: string;
  ok: boolean;
  durationMs: number;
  stepsCount: number;
  needsApproval?: boolean;
  blockedReason?: string;
  summary?: string;
  createdAt: number;
}

export interface SessionPrecis {
  conversationId: string;
  title: string;
  /** One-line gist of the whole chat. */
  summary: string;
  /** Small bulleted précis of what was said and done in the chat. */
  bullets: string[];
  /** Salient keywords for retrieval. */
  topics: string[];
  /** Named people, products, places, or files mentioned. */
  entities: string[];
  /** Unfinished threads worth following up. */
  openThreads: string[];
  messageCount: number;
  updatedAt: string;
}

export interface ConversationSummaryItem {
  id: string;
  title: string;
  projectId?: string | null;
  /** True when the user archived this chat (lifecycle store, not a db column). */
  archived?: boolean;
  precis: string;
  bullets?: string[];
  topics?: string[];
  messageCount: number;
  updatedAt: string;
  createdAt: string;
}

export type LearnedWorkflowSource = 'text' | 'show' | 'mixed';

export interface LearnedWorkflowTarget {
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  testId?: string;
  id?: string;
  cssSelector?: string;
  textSnippet?: string;
  tagName?: string;
  frameUrl?: string;
  x?: number;
  y?: number;
  viewport?: { width: number; height: number };
}

export interface LearnedWorkflowStep {
  id: string;
  kind:
    | 'navigate'
    | 'click'
    | 'fill'
    | 'fill_secret'
    | 'press'
    | 'scroll'
    | 'select'
    | 'submit'
    | 'new_tab'
    | 'tab_switch'
    | 'pause_for_verification'
    | 'agent_note';
  label: string;
  url?: string;
  value?: string;
  key?: string;
  deltaY?: number;
  tabId?: string;
  secretHint?: string;
  target?: LearnedWorkflowTarget;
  timestamp?: number;
}

export interface LearnedWorkflow {
  id: string;
  name: string;
  slug: string;
  aliases: string[];
  description: string;
  source: LearnedWorkflowSource;
  instructions: string;
  steps: LearnedWorkflowStep[];
  parameters: string[];
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number | null;
  runCount: number;
}

export interface LearnRecordingState {
  active: boolean;
  sessionId: string | null;
  startedAt: number | null;
  tabId: string | null;
  stepCount: number;
  steps: LearnedWorkflowStep[];
  pausedForVerification?: boolean;
  error?: string | null;
}
