export type ThemePreference = 'auto' | 'system' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';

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
    larkCard?: { last4: string; brand: string };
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
  speaker: 'lark' | 'callee';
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

export interface ToolRunStep {
  id: string;
  tool: 'web_search' | 'browse_page' | 'terminal' | 'generate_widget' | 'create_page' | 'memory' | 'call' | 'calendar' | 'connector';
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  output?: string;
  durationMs?: number;
}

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
    | 'declined';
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
  body: string; // JSX/TSX expression returned by LarkRemoteWidget
  ownTopLine?: boolean;
  foldExempt?: boolean;
  openAtStart?: boolean;
  siteOrigin?: string;
  header: {
    title?: string;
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
  plan: 'pro' | 'pro2' | 'pro3';
  planLabel: string;
  multiplier: '1x' | '10x' | '20x';
  usagePercent: number;
  usedCredits: number;
  totalCredits: number;
  resetsInDays: number;
  resetsInHours: number;
  autoTopup: boolean;
  priceMonthly: number;
}

export type ComputerUseMode = 'microvm' | 'browser-cdp' | 'host';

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
  wallpaperMode: 'ambient' | 'sky' | 'twilight' | 'kerr';
  grainOverlay?: boolean;
  skySimHour: number | null; // null = live clock
  skySimWmoCode: number | null; // null = live weather
  skySimCloud: number | null;
  soulPrompt: string;
  activeProvider: 'antigravity' | 'lark-core' | 'built-in' | 'openai' | 'anthropic' | 'gemini';
  activeModel: string;
  liveModel?: string;
  apiKeys: {
    openai?: string;
    anthropic?: string;
    gemini?: string;
    groq?: string;
  };
  projectLockPin?: string;
  hostControlAllowed?: boolean;
  computerUseMode?: ComputerUseMode;
  connectedBrowserCdpUrl?: string;
  dailyMemoryAutoExtract?: boolean;
  lastDailyMemoryAt?: number;
  selectedProjectRootDefault?: string;
  harkFlags?: Record<string, boolean>;
}

export interface LarkCoreStatus {
  engine: 'lark-core';
  vendor: 'Anvaya.sh';
  available: boolean;
  headless: boolean;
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
  connected: boolean;
  cdpUrl: string;
  mode: 'microvm' | 'browser-cdp' | 'zen-bridge' | 'lark-firefox';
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
    | 'screenshot';
  tabId?: string;
  url?: string;
  selector?: string;
  text?: string;
  key?: string;
  deltaY?: number;
  engine?: 'chromium-cdp' | 'lark-firefox' | 'zen' | 'microvm';
}

export interface BrowserActionResult {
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
  antigravitySupportsLiveAudio: boolean;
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
