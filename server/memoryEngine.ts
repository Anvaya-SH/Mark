import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type {
  DailyMemoryExtractResult,
  MemoryItem,
  UserPreferences,
} from '../shared/types.ts';
import { db as defaultDb } from './db.ts';

const execFileAsync = promisify(execFile);

export type MemoryCategory =
  | 'preference'
  | 'fact'
  | 'project'
  | 'contact'
  | 'routine'
  | 'reminder';

export interface ExtractedMemoryCandidate {
  content: string;
  category: MemoryCategory;
  confidence: number;
  extractedDate: string;
  sourceType: NonNullable<MemoryItem['sourceType']>;
  source: string;
  subjectKey?: string;
  kind?: MemoryItem['kind'];
  importance?: number;
  sourceConversationId?: string;
}

export interface ExtractDailyMemoriesOptions {
  date?: string;
  query?: string;
  useLlm?: boolean;
  memoriesDir?: string;
  limitMessages?: number;
  writeDigest?: boolean;
}

export interface DailyMemoryExtractFullResult extends DailyMemoryExtractResult {
  updatedCount: number;
  skippedCount: number;
  digestPath?: string;
  usedLlm: boolean;
  sourcesScanned: {
    messages: number;
    homeCards: number;
    scheduledTasks: number;
    projects: number;
    notes: number;
  };
}

interface ScannedContext {
  dateStr: string;
  messages: { id: string; conversationId: string; role: string; content: string; createdAt: string }[];
  homeCards: { id: string; kind: string; title?: string; text?: string; updatedAt: string }[];
  scheduledTasks: { id: string; name: string; prompt: string; scheduleDescribe: string; enabled: boolean }[];
  projects: {
    id: string;
    title: string;
    description?: string;
    rootPath?: string;
    pageTitle?: string;
    pageMarkdown?: string;
    workspaceSummary?: string;
  }[];
  notes: { filename: string; content: string }[];
  preferences: Partial<UserPreferences>;
}

const VALID_CATEGORIES = new Set<MemoryCategory>([
  'preference',
  'fact',
  'project',
  'contact',
  'routine',
  'reminder',
]);

const SENSITIVE_PATH_PREFIXES = ['/etc', '/root', '/proc', '/sys', '/dev', '/boot'];
const SECRET_LINE_RE = /(api[_-]?key|secret|token|password|private[_-]?key|bearer\s+[a-z0-9._-]{10,}|sk-[a-z0-9]{10,})/i;

export function getDefaultMemoriesDir(): string {
  return path.join(os.homedir(), '.lark', 'memories');
}

export function getDailyDigestPath(dateStr?: string, memoriesDir?: string): string {
  const safeDate = normalizeDateStr(dateStr);
  const dir = memoriesDir || getDefaultMemoriesDir();
  return path.join(dir, `${safeDate}.md`);
}

export function isMemoryTestMode(): boolean {
  return (
    process.env.LARK_DB_PATH === ':memory:' ||
    process.env.VITEST === 'true' ||
    process.env.NODE_ENV === 'test'
  );
}

export function normalizeDateStr(dateStr?: string): string {
  if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())) {
    return dateStr.trim();
  }
  return new Date().toISOString().slice(0, 10);
}

export function categoryToScope(category: MemoryCategory): MemoryItem['scope'] {
  switch (category) {
    case 'preference':
      return 'preferences';
    case 'project':
      return 'projects';
    case 'contact':
      return 'organization';
    case 'fact':
    case 'routine':
    case 'reminder':
    default:
      return 'personal';
  }
}

export function categoryToKind(category: MemoryCategory): MemoryItem['kind'] {
  switch (category) {
    case 'preference':
      return 'preference';
    case 'project':
      return 'project';
    case 'contact':
      return 'contact';
    case 'routine':
      return 'routine';
    case 'reminder':
      return 'reminder';
    case 'fact':
    default:
      return 'fact';
  }
}

export function readDailyDigest(dateStr?: string, memoriesDir?: string): string | null {
  try {
    const filePath = getDailyDigestPath(dateStr, memoriesDir);
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as { name: string }[];
    return new Set(rows.map((r) => String(r.name)));
  } catch {
    return new Set();
  }
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { name?: string } | undefined;
    return Boolean(row?.name);
  } catch {
    return false;
  }
}

function readPreferencesFromDb(db: DatabaseSync): Partial<UserPreferences> {
  if (!tableExists(db, 'kv_store')) return {};
  try {
    const row = db
      .prepare("SELECT valueJson FROM kv_store WHERE key = 'preferences'")
      .get() as { valueJson?: string } | undefined;
    if (!row?.valueJson) return {};
    return JSON.parse(row.valueJson) as Partial<UserPreferences>;
  } catch {
    return {};
  }
}

function writePreferencesToDb(db: DatabaseSync, patch: Partial<UserPreferences>): void {
  if (!tableExists(db, 'kv_store')) return;
  try {
    const current = readPreferencesFromDb(db);
    const next = { ...current, ...patch };
    db.prepare(
      "INSERT INTO kv_store (key, valueJson) VALUES ('preferences', ?) ON CONFLICT(key) DO UPDATE SET valueJson = excluded.valueJson"
    ).run(JSON.stringify(next));
  } catch {
    // ignore kv_store write errors during auto-extract
  }
}

function redactSecrets(text: string): string {
  return text
    .split('\n')
    .filter((line) => !SECRET_LINE_RE.test(line))
    .join('\n')
    .trim();
}

function summarizeProjectDirectory(rootPath: string): string | undefined {
  try {
    const resolved = path.resolve(rootPath);
    if (SENSITIVE_PATH_PREFIXES.some((p) => resolved === p || resolved.startsWith(`${p}/`))) {
      return undefined;
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      return undefined;
    }
    const entries = fs
      .readdirSync(resolved, { withFileTypes: true })
      .filter((d) => !d.name.startsWith('.env') && d.name !== 'node_modules' && d.name !== '.git' && d.name !== 'dist' && d.name !== '__pycache__' && d.name !== '.venv')
      .slice(0, 18)
      .map((d) => (d.isDirectory() ? `${d.name}/` : d.name));

    const parts: string[] = [];
    if (entries.length > 0) {
      parts.push(`Files: ${entries.join(', ')}`);
    }

    for (const docName of ['README.md', 'NOTES.md', 'ARCHITECTURE.md']) {
      const docPath = path.join(resolved, docName);
      if (fs.existsSync(docPath) && fs.statSync(docPath).isFile()) {
        const raw = fs.readFileSync(docPath, 'utf8').slice(0, 700);
        const safe = redactSecrets(raw).replace(/\s+/g, ' ').slice(0, 280);
        if (safe) {
          parts.push(`${docName}: ${safe}`);
          break;
        }
      }
    }

    return parts.length > 0 ? parts.join(' | ') : undefined;
  } catch {
    return undefined;
  }
}

function scanSources(db: DatabaseSync, opts: ExtractDailyMemoriesOptions = {}): ScannedContext {
  const dateStr = normalizeDateStr(opts.date);
  const limitMessages = Math.max(10, Math.min(opts.limitMessages ?? 120, 300));
  const queryLower = opts.query?.trim().toLowerCase();

  // 1. Messages across all active threads & projects
  const messages: ScannedContext['messages'] = [];
  if (tableExists(db, 'messages')) {
    const rows = db
      .prepare('SELECT id, conversationId, role, content, createdAt FROM messages ORDER BY createdAt DESC LIMIT ?')
      .all(limitMessages) as Record<string, unknown>[];
    for (const r of rows) {
      const content = String(r.content || '').trim();
      if (!content || String(r.role) === 'system') continue;
      if (queryLower && !content.toLowerCase().includes(queryLower)) continue;
      messages.push({
        id: String(r.id),
        conversationId: String(r.conversationId),
        role: String(r.role),
        content: content.slice(0, 600),
        createdAt: String(r.createdAt || ''),
      });
    }
  }

  // 2. Home cards / tiles / panels
  const homeCards: ScannedContext['homeCards'] = [];
  if (tableExists(db, 'home_cards')) {
    const rows = db
      .prepare('SELECT id, kind, payloadJson, presentationJson, updatedAt FROM home_cards ORDER BY updatedAt DESC LIMIT 40')
      .all() as Record<string, unknown>[];
    for (const r of rows) {
      let title: string | undefined;
      let text: string | undefined;
      try {
        const payload = r.payloadJson ? JSON.parse(String(r.payloadJson)) : null;
        if (payload) {
          title = payload.title || payload.task || undefined;
          text = payload.sentence || payload.reason || payload.matter || undefined;
        }
      } catch {
        // ignore malformed json
      }
      try {
        const pres = r.presentationJson ? JSON.parse(String(r.presentationJson)) : null;
        if (pres) {
          title = title || pres.header?.title || pres.fallback?.title;
          text = text || pres.fallback?.text;
        }
      } catch {
        // ignore
      }
      if (title || text) {
        homeCards.push({
          id: String(r.id),
          kind: String(r.kind || 'card'),
          title,
          text,
          updatedAt: String(r.updatedAt || ''),
        });
      }
    }
  }

  for (const extraTable of ['home_tiles', 'panels']) {
    if (tableExists(db, extraTable)) {
      try {
        const rows = db.prepare(`SELECT * FROM ${extraTable} LIMIT 30`).all() as Record<string, unknown>[];
        for (const r of rows) {
          const title = String(r.title || r.name || '').trim();
          const text = String(r.content || r.description || r.summary || '').trim();
          if (title || text) {
            homeCards.push({
              id: String(r.id || `${extraTable}-${homeCards.length}`),
              kind: extraTable,
              title: title || undefined,
              text: text || undefined,
              updatedAt: String(r.updatedAt || r.createdAt || ''),
            });
          }
        }
      } catch {
        // ignore optional table shape mismatches
      }
    }
  }

  // 3. Scheduled tasks
  const scheduledTasks: ScannedContext['scheduledTasks'] = [];
  if (tableExists(db, 'scheduled_tasks')) {
    const rows = db
      .prepare('SELECT id, name, prompt, scheduleDescribe, enabled FROM scheduled_tasks LIMIT 40')
      .all() as Record<string, unknown>[];
    for (const r of rows) {
      scheduledTasks.push({
        id: String(r.id),
        name: String(r.name || ''),
        prompt: String(r.prompt || '').slice(0, 300),
        scheduleDescribe: String(r.scheduleDescribe || ''),
        enabled: Boolean(r.enabled),
      });
    }
  }

  // 4. Projects (with optional rootPath workspace summary)
  const projects: ScannedContext['projects'] = [];
  if (tableExists(db, 'projects')) {
    const projCols = getTableColumns(db, 'projects');
    const hasRootSnake = projCols.has('root_path');
    const hasRootCamel = projCols.has('rootPath');
    const rows = db
      .prepare('SELECT * FROM projects ORDER BY updatedAt DESC LIMIT 30')
      .all() as Record<string, unknown>[];
    for (const r of rows) {
      const rootPathRaw = hasRootSnake ? r.root_path : hasRootCamel ? r.rootPath : undefined;
      const rootPath = rootPathRaw ? String(rootPathRaw).trim() : undefined;
      const workspaceSummary = rootPath ? summarizeProjectDirectory(rootPath) : undefined;
      projects.push({
        id: String(r.id),
        title: String(r.title || ''),
        description: r.description ? String(r.description) : undefined,
        rootPath,
        pageTitle: r.pageTitle ? String(r.pageTitle) : undefined,
        pageMarkdown: r.pageMarkdown ? String(r.pageMarkdown).slice(0, 400) : undefined,
        workspaceSummary,
      });
    }
  }

  // 5. Optional local daily notes / Lark journal directory (~/.lark/memories/*.md)
  const notes: ScannedContext['notes'] = [];
  const skipNotes = isMemoryTestMode() && !opts.memoriesDir;
  if (!skipNotes) {
    const dir = opts.memoriesDir || getDefaultMemoriesDir();
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        const mdFiles = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.md') && !f.startsWith('.') && !f.toLowerCase().includes('secret'))
          .sort()
          .reverse()
          .slice(0, 5);
        for (const f of mdFiles) {
          if (f === `${dateStr}.md`) continue;
          const raw = fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 1500);
          const safe = redactSecrets(raw);
          if (safe) {
            notes.push({ filename: f, content: safe });
          }
        }
      }
    } catch {
      // ignore unreadable notes dir
    }
  }

  const preferences = readPreferencesFromDb(db);

  return {
    dateStr,
    messages,
    homeCards,
    scheduledTasks,
    projects,
    notes,
    preferences,
  };
}

function buildAgyExtractionPrompt(ctx: ScannedContext): string {
  const msgLines = ctx.messages
    .slice(0, 45)
    .reverse()
    .map((m) => `[${m.createdAt.slice(0, 16)}] (${m.conversationId}) ${m.role}: ${m.content.replace(/\s+/g, ' ')}`)
    .join('\n');

  const projLines = ctx.projects
    .map((p) => `- ${p.title}${p.rootPath ? ` (${p.rootPath})` : ''}${p.description ? `: ${p.description}` : ''}${p.workspaceSummary ? ` [${p.workspaceSummary}]` : ''}`)
    .join('\n');

  const taskLines = ctx.scheduledTasks
    .filter((t) => t.enabled)
    .map((t) => `- ${t.name} (${t.scheduleDescribe}): ${t.prompt}`)
    .join('\n');

  const cardLines = ctx.homeCards
    .slice(0, 15)
    .map((c) => `- [${c.kind}] ${c.title || ''} ${c.text || ''}`.trim())
    .join('\n');

  const noteLines = ctx.notes
    .map((n) => `### ${n.filename}\n${n.content.slice(0, 600)}`)
    .join('\n');

  return `You are Lark's Daily Memory Extraction Engine. Analyze the user's activity for ${ctx.dateStr} and extract ONLY high-signal, durable personal memories (no trivial chit-chat, no secrets/API keys).

Return STRICT JSON ONLY (no markdown fences, no commentary) matching this exact schema:
{
  "memories": [
    {
      "content": "Concise standalone memory sentence",
      "category": "preference | fact | project | contact | routine | reminder",
      "confidence": 0.85,
      "extractedDate": "${ctx.dateStr}",
      "sourceType": "conversation | daily-digest | workspace"
    }
  ]
}

User Preferences Snapshot:
- Name: ${ctx.preferences.name || 'Unknown'}
- Location: ${ctx.preferences.location || 'Unknown'}
- Theme: ${ctx.preferences.theme || 'dark'}, Wallpaper: ${ctx.preferences.wallpaperMode || 'ambient'}

Active Projects:
${projLines || '- None'}

Scheduled Routines:
${taskLines || '- None'}

Home Tiles & Events:
${cardLines || '- None'}

Recent Messages:
${msgLines || '- None'}

Recent Journal Notes:
${noteLines || '- None'}`;
}

function parseAgyJson(raw: string, fallbackDate: string): ExtractedMemoryCandidate[] {
  let cleaned = raw.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }
  // Find outermost JSON object or array
  const objStart = cleaned.indexOf('{');
  const arrStart = cleaned.indexOf('[');
  if (objStart === -1 && arrStart === -1) return [];

  const jsonSlice =
    arrStart !== -1 && (objStart === -1 || arrStart < objStart)
      ? cleaned.slice(arrStart, cleaned.lastIndexOf(']') + 1)
      : cleaned.slice(objStart, cleaned.lastIndexOf('}') + 1);

  const parsed = JSON.parse(jsonSlice) as unknown;
  const items: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { memories?: unknown[] }).memories)
      ? (parsed as { memories: unknown[] }).memories
      : [];

  const results: ExtractedMemoryCandidate[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const content = String(rec.content || '').trim();
    if (!content || content.length < 6 || SECRET_LINE_RE.test(content)) continue;
    const rawCat = String(rec.category || 'fact').toLowerCase().trim() as MemoryCategory;
    const category: MemoryCategory = VALID_CATEGORIES.has(rawCat) ? rawCat : 'fact';
    const rawConf = Number(rec.confidence);
    const confidence = Number.isFinite(rawConf) ? Math.max(0, Math.min(1, rawConf)) : 0.8;
    const extractedDate = normalizeDateStr(typeof rec.extractedDate === 'string' ? rec.extractedDate : fallbackDate);
    const rawSrcType = String(rec.sourceType || 'conversation');
    const sourceType: NonNullable<MemoryItem['sourceType']> =
      rawSrcType === 'daily-digest' || rawSrcType === 'workspace' || rawSrcType === 'manual'
        ? rawSrcType
        : 'conversation';

    results.push({
      content,
      category,
      confidence,
      extractedDate,
      sourceType,
      source: `agy:${category}`,
      subjectKey: inferSubjectKey(content, category),
      kind: categoryToKind(category),
      importance: confidence,
    });
  }
  return results;
}

async function runAgyExtraction(ctx: ScannedContext, model?: string): Promise<ExtractedMemoryCandidate[]> {
  const prompt = buildAgyExtractionPrompt(ctx);
  const modelFlag = model && model.startsWith('gemini') ? model : 'gemini-4-hydrogen-medium';
  const { stdout } = await execFileAsync(
    'agy',
    ['--settings={"modelProvider":null}', '-p', '--output-format', 'text', '--disable-slash-commands', '--model', modelFlag, prompt],
    { timeout: 15000, maxBuffer: 2 * 1024 * 1024 }
  );
  if (!stdout || !stdout.trim()) return [];
  return parseAgyJson(stdout, ctx.dateStr);
}

function cleanSnippet(text: string, maxLen = 140): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/^[,.\s-]+|[,.\s-]+$/g, '')
    .trim()
    .slice(0, maxLen);
}

export function extractHeuristicFromTurn(
  userMsg: string,
  assistantMsg: string,
  dateStr: string,
  threadId = 'chat'
): ExtractedMemoryCandidate[] {
  const candidates: ExtractedMemoryCandidate[] = [];
  const text = `${userMsg}\n${assistantMsg}`.trim();
  if (!text) return candidates;

  const userClean = userMsg.trim();
  const add = (
    content: string,
    category: MemoryCategory,
    confidence: number,
    subjectKey?: string,
    sourceType: NonNullable<MemoryItem['sourceType']> = 'conversation'
  ) => {
    const c = cleanSnippet(content, 180);
    if (c.length < 6 || SECRET_LINE_RE.test(c)) return;
    candidates.push({
      content: c,
      category,
      confidence,
      extractedDate: dateStr,
      sourceType,
      source: `heuristic:${threadId}`,
      subjectKey: subjectKey || inferSubjectKey(c, category),
      kind: categoryToKind(category),
      importance: confidence,
      sourceConversationId: threadId,
    });
  };

  // 1. Preferences: theme, wallpaper, UI, tools, watches, general "I prefer / I like / always use"
  const themeMatch = userClean.match(/\b(?:prefer|use|switch to|like)\s+(dark|light|system|auto)\s*(?:mode|theme)\b/i);
  if (themeMatch) {
    add(`Prefers ${themeMatch[1].toLowerCase()} mode`, 'preference', 0.92, 'pref:theme');
  }

  const wallpaperMatch = userClean.match(/\b(?:wallpaper|background)\s*(?:to|mode|:)?\s*(ambient|sky|twilight|kerr|black\s*hole|alpine)\b/i);
  if (wallpaperMatch) {
    add(`Prefers ${wallpaperMatch[1].toLowerCase()} wallpaper`, 'preference', 0.9, 'pref:wallpaper');
  }

  const preferPattern = userClean.match(/\b(?:i\s+prefer|i\s+always\s+use|my\s+favorite\s+\w+\s+is|call\s+me)\s+([^.!?\n]{4,90})/i);
  if (preferPattern) {
    add(`User preference: ${preferPattern[0]}`, 'preference', 0.85);
  }

  const watchMatch = userClean.match(/\b(?:watch|timepiece|seiko|rolex|omega|casio|garmin|apple watch)\b[^.!?\n]{0,70}/i);
  if (watchMatch && /\b(prefer|like|wear|want|buy|budget|looking)\b/i.test(userClean)) {
    add(`Watch interest: ${watchMatch[0]}`, 'preference', 0.82, 'pref:watch');
  }

  // 2. Projects & local paths
  const pathMatches = userClean.match(/(?:~\/|\/home\/[a-zA-Z0-9._-]+\/)[^\s"'`,;)]+/g);
  if (pathMatches) {
    for (const p of pathMatches.slice(0, 2)) {
      const folderName = path.basename(p.replace(/\/+$/, '')) || p;
      add(`Working on project directory ${p} (${folderName})`, 'project', 0.88, `project:path:${p}`);
    }
  }

  const projectPhrase = userClean.match(/\b(?:working on|building|developing|project called)\s+([A-Za-z0-9_.-]{2,40}(?:\s+[A-Za-z0-9_.-]{2,25})?)/i);
  if (projectPhrase) {
    add(`Active coding project: ${projectPhrase[1]}`, 'project', 0.84, `project:${projectPhrase[1].toLowerCase()}`);
  }

  // 3. Device / Environment / Location facts
  const locMatch = userClean.match(/\b(?:i\s+(?:live|am\s+based|am)\s+in|location\s*(?:is|:))\s+([A-Z][a-zA-Z\s,]{2,40})/i);
  if (locMatch) {
    add(`Based in ${locMatch[1].trim()}`, 'fact', 0.9, 'fact:location');
  }

  if (/\b(omarchy|hyprland|arch\s+linux|docker|micro-?vm|waybar|wayland)\b/i.test(userClean)) {
    const envTags = Array.from(
      new Set(
        (userClean.match(/\b(omarchy|hyprland|arch\s+linux|docker|micro-?vm|waybar|wayland)\b/gi) || []).map((s) =>
          s.toLowerCase()
        )
      )
    );
    if (envTags.length > 0) {
      add(`Uses ${envTags.join(', ')} environment`, 'fact', 0.82, `fact:env:${envTags.sort().join(',')}`);
    }
  }

  // 4. Contacts
  const contactMatch = userClean.match(/\b(?:email|call|meet\s+with|message|ping)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\b/);
  if (contactMatch && !/^(Lark|Friday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Today|Tomorrow)$/i.test(contactMatch[1])) {
    add(`Contact: ${contactMatch[1]}`, 'contact', 0.78, `contact:${contactMatch[1].toLowerCase()}`);
  }

  // 5. Routines
  const routineMatch = userClean.match(/\b(?:every\s+(?:morning|evening|night|day|week|monday|tuesday|wednesday|thursday|friday)|daily\s+at\s+\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b[^.!?\n]{0,70}/i);
  if (routineMatch) {
    add(`Routine: ${routineMatch[0]}`, 'routine', 0.82);
  }

  // 6. Reminders & commitments
  const reminderMatch = userClean.match(/\b(?:remind\s+me\s+to|remember\s+to|don't\s+forget\s+to|need\s+to\s+\w+.*?\bby\b)\s+([^.!?\n]{5,90})/i);
  if (reminderMatch) {
    add(`Reminder: ${reminderMatch[1]}`, 'reminder', 0.88);
  }

  return candidates;
}

function extractHeuristicFromContext(ctx: ScannedContext): ExtractedMemoryCandidate[] {
  const candidates: ExtractedMemoryCandidate[] = [];

  // Preferences from kv_store
  if (ctx.preferences.location) {
    candidates.push({
      content: `User is based in ${ctx.preferences.location}`,
      category: 'fact',
      confidence: 0.95,
      extractedDate: ctx.dateStr,
      sourceType: 'workspace',
      source: 'preferences:location',
      subjectKey: 'fact:location',
    });
  }
  if (ctx.preferences.theme) {
    candidates.push({
      content: `Prefers ${ctx.preferences.theme} mode${ctx.preferences.wallpaperMode ? ` with ${ctx.preferences.wallpaperMode} wallpaper` : ''}`,
      category: 'preference',
      confidence: 0.92,
      extractedDate: ctx.dateStr,
      sourceType: 'workspace',
      source: 'preferences:theme',
      subjectKey: 'pref:theme',
    });
  }

  // Projects from SQLite projects table + rootPath workspace summaries
  for (const p of ctx.projects) {
    if (!p.title) continue;
    const descPart = p.description ? ` — ${cleanSnippet(p.description, 80)}` : '';
    const pathPart = p.rootPath ? ` at ${p.rootPath}` : '';
    candidates.push({
      content: `Active project: ${p.title}${pathPart}${descPart}`,
      category: 'project',
      confidence: 0.92,
      extractedDate: ctx.dateStr,
      sourceType: 'workspace',
      source: `project:${p.id}`,
      subjectKey: `project:${p.title.toLowerCase().trim()}`,
    });
  }

  // Scheduled tasks -> routines
  for (const t of ctx.scheduledTasks) {
    if (!t.enabled || !t.name) continue;
    candidates.push({
      content: `Scheduled routine: ${t.name} (${t.scheduleDescribe})`,
      category: 'routine',
      confidence: 0.9,
      extractedDate: ctx.dateStr,
      sourceType: 'workspace',
      source: `schedule:${t.id}`,
      subjectKey: `routine:${t.name.toLowerCase().trim()}`,
    });
  }

  // Home cards -> reminders / active items
  for (const c of ctx.homeCards.slice(0, 8)) {
    const label = cleanSnippet([c.title, c.text].filter(Boolean).join(': '), 140);
    if (label.length >= 10 && c.kind === 'proactivity_card') {
      candidates.push({
        content: `Active Home item: ${label}`,
        category: 'reminder',
        confidence: 0.76,
        extractedDate: ctx.dateStr,
        sourceType: 'workspace',
        source: `home:${c.id}`,
      });
    }
  }

  // Messages
  for (const m of ctx.messages) {
    if (m.role !== 'user') continue;
    const turnCandidates = extractHeuristicFromTurn(m.content, '', ctx.dateStr, m.conversationId);
    candidates.push(...turnCandidates);
  }

  // Daily notes
  for (const n of ctx.notes) {
    const lines = n.content.split('\n').filter((l) => l.trim().startsWith('- ')).slice(0, 6);
    for (const line of lines) {
      const cleaned = cleanSnippet(line.replace(/^-\s+/, ''), 160);
      if (cleaned.length >= 8) {
        candidates.push({
          content: cleaned,
          category: 'fact',
          confidence: 0.75,
          extractedDate: ctx.dateStr,
          sourceType: 'daily-digest',
          source: `note:${n.filename}`,
        });
      }
    }
  }

  return candidates;
}

function normalizeForComparison(text: string): string {
  return text
    .toLowerCase()
    .replace(/^(user preference:|active project:|scheduled routine:|reminder:|contact:|active home item:)\s*/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(text: string): Set<string> {
  const stopWords = new Set(['the', 'a', 'an', 'is', 'are', 'in', 'at', 'to', 'of', 'for', 'and', 'with', 'user', 'prefers']);
  return new Set(
    normalizeForComparison(text)
      .split(' ')
      .filter((w) => w.length > 1 && !stopWords.has(w))
  );
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const t of a) {
    if (b.has(t)) intersection++;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function inferSubjectKey(content: string, category: MemoryCategory): string | undefined {
  const lower = content.toLowerCase();
  if (category === 'preference') {
    if (/\b(dark|light|system|auto)\s*mode\b|\btheme\b/.test(lower)) return 'pref:theme';
    if (/\bwallpaper\b/.test(lower)) return 'pref:wallpaper';
    if (/\bwatch\b/.test(lower)) return 'pref:watch';
  }
  if (category === 'fact') {
    if (/\b(based in|lives in|location)\b/.test(lower)) return 'fact:location';
  }
  if (category === 'project') {
    const m = lower.match(/active project:\s*([a-z0-9 _-]{2,35})/);
    if (m) return `project:${m[1].trim()}`;
  }
  return undefined;
}

function loadExistingMemories(db: DatabaseSync): MemoryItem[] {
  if (!tableExists(db, 'memories')) return [];
  const rows = db.prepare('SELECT * FROM memories ORDER BY createdAt DESC').all() as Record<string, unknown>[];
  return rows.map((r) => ({
    id: String(r.id),
    content: String(r.content),
    scope: (r.scope as MemoryItem['scope']) || 'personal',
    status: (r.status as MemoryItem['status']) || 'accepted',
    source: String(r.source || 'daily-memory'),
    sourceType: r.source_type ? (String(r.source_type) as MemoryItem['sourceType']) : undefined,
    extractedDate: r.extracted_date ? String(r.extracted_date) : undefined,
    confidence: r.confidence != null ? Number(r.confidence) : undefined,
    kind: r.kind ? (String(r.kind) as MemoryItem['kind']) : undefined,
    subjectKey: r.subject_key ? String(r.subject_key) : undefined,
    importance: r.importance != null ? Number(r.importance) : undefined,
    lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : undefined,
    sourceConversationId: r.source_conversation_id ? String(r.source_conversation_id) : undefined,
    createdAt: String(r.createdAt || new Date().toISOString()),
  }));
}

function persistMemory(db: DatabaseSync, item: MemoryItem): void {
  if (!tableExists(db, 'memories')) return;
  db.prepare(`
    INSERT INTO memories (
      id, content, scope, status, source, source_type, extracted_date, confidence,
      kind, subject_key, importance, last_seen_at, source_conversation_id, updated_at, createdAt
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      content = excluded.content,
      scope = excluded.scope,
      status = excluded.status,
      source = excluded.source,
      source_type = COALESCE(excluded.source_type, memories.source_type),
      extracted_date = COALESCE(excluded.extracted_date, memories.extracted_date),
      confidence = COALESCE(excluded.confidence, memories.confidence),
      kind = COALESCE(excluded.kind, memories.kind),
      subject_key = COALESCE(excluded.subject_key, memories.subject_key),
      importance = COALESCE(excluded.importance, memories.importance),
      last_seen_at = COALESCE(excluded.last_seen_at, memories.last_seen_at),
      source_conversation_id = COALESCE(excluded.source_conversation_id, memories.source_conversation_id),
      updated_at = excluded.updated_at
  `).run(
    item.id,
    item.content,
    item.scope,
    item.status,
    item.source,
    item.sourceType ?? null,
    item.extractedDate ?? null,
    item.confidence ?? null,
    item.kind ?? null,
    item.subjectKey ?? null,
    item.importance ?? null,
    item.lastSeenAt ?? null,
    item.sourceConversationId ?? null,
    item.updatedAt ?? new Date().toISOString(),
    item.createdAt
  );
}

function deduplicateBatch(candidates: ExtractedMemoryCandidate[]): ExtractedMemoryCandidate[] {
  const unique: ExtractedMemoryCandidate[] = [];
  const normSeen = new Map<string, number>();
  const subjectSeen = new Map<string, number>();

  for (const cand of candidates) {
    const norm = normalizeForComparison(cand.content);
    if (!norm || norm.length < 4) continue;

    const existingNormIdx = normSeen.get(norm);
    if (existingNormIdx !== undefined) {
      if (cand.confidence > unique[existingNormIdx].confidence) {
        unique[existingNormIdx] = cand;
      }
      continue;
    }

    if (cand.subjectKey) {
      const existingSubIdx = subjectSeen.get(cand.subjectKey);
      if (existingSubIdx !== undefined) {
        const prev = unique[existingSubIdx];
        if (cand.confidence > prev.confidence || (cand.confidence === prev.confidence && cand.content.length > prev.content.length)) {
          unique[existingSubIdx] = cand;
          normSeen.set(norm, existingSubIdx);
        }
        continue;
      }
      subjectSeen.set(cand.subjectKey, unique.length);
    }

    normSeen.set(norm, unique.length);
    unique.push(cand);
  }
  return unique;
}

function deduplicateAndSave(
  db: DatabaseSync,
  rawCandidates: ExtractedMemoryCandidate[]
): { saved: MemoryItem[]; insertedCount: number; updatedCount: number; skippedCount: number } {
  const candidates = deduplicateBatch(rawCandidates);
  const existing = loadExistingMemories(db);
  const existingMeta = existing.map((m) => ({
    item: m,
    norm: normalizeForComparison(m.content),
    tokens: tokenSet(m.content),
    subjectKey: inferSubjectKey(m.content, scopeToApproxCategory(m.scope)),
  }));

  const saved: MemoryItem[] = [];
  let insertedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;

  for (const cand of candidates) {
    const candNorm = normalizeForComparison(cand.content);
    if (!candNorm || candNorm.length < 4) {
      skippedCount++;
      continue;
    }
    const candTokens = tokenSet(cand.content);
    const scope = categoryToScope(cand.category);
    const nowIso = new Date().toISOString();

    // Find matching existing memory by exact norm, subjectKey, or semantic token overlap
    let matchIdx = existingMeta.findIndex((e) => e.norm === candNorm);
    if (matchIdx === -1 && cand.subjectKey) {
      matchIdx = existingMeta.findIndex((e) => e.subjectKey && e.subjectKey === cand.subjectKey);
    }
    if (matchIdx === -1) {
      matchIdx = existingMeta.findIndex((e) => {
        if (e.item.scope !== scope) return false;
        if (e.norm.includes(candNorm) || candNorm.includes(e.norm)) return true;
        return jaccardSimilarity(e.tokens, candTokens) >= 0.72;
      });
    }

    if (matchIdx !== -1) {
      const prev = existingMeta[matchIdx];
      if (prev.norm === candNorm) {
        skippedCount++;
        continue;
      }
      // Update older conflicting/less-complete entry cleanly
      const updated: MemoryItem = {
        ...prev.item,
        content: cand.content,
        scope,
        status: cand.confidence >= 0.7 ? 'accepted' : prev.item.status,
        source: cand.source,
        sourceType: cand.sourceType,
        extractedDate: cand.extractedDate,
        confidence: cand.confidence,
        kind: cand.kind ?? categoryToKind(cand.category),
        subjectKey: cand.subjectKey ?? prev.item.subjectKey,
        importance: cand.importance ?? cand.confidence,
        lastSeenAt: nowIso,
        sourceConversationId: cand.sourceConversationId ?? prev.item.sourceConversationId,
      };
      persistMemory(db, updated);
      existingMeta[matchIdx] = {
        item: updated,
        norm: candNorm,
        tokens: candTokens,
        subjectKey: cand.subjectKey,
      };
      saved.push(updated);
      updatedCount++;
      continue;
    }

    const newItem: MemoryItem = {
      id: `mem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      content: cand.content,
      scope,
      status: cand.confidence >= 0.7 ? 'accepted' : 'pending',
      source: cand.source,
      sourceType: cand.sourceType,
      extractedDate: cand.extractedDate,
      confidence: cand.confidence,
      kind: cand.kind ?? categoryToKind(cand.category),
      subjectKey: cand.subjectKey,
      importance: cand.importance ?? cand.confidence,
      lastSeenAt: nowIso,
      sourceConversationId: cand.sourceConversationId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    persistMemory(db, newItem);
    existingMeta.push({
      item: newItem,
      norm: candNorm,
      tokens: candTokens,
      subjectKey: cand.subjectKey,
    });
    saved.push(newItem);
    insertedCount++;
  }

  return { saved, insertedCount, updatedCount, skippedCount };
}

function scopeToApproxCategory(scope: MemoryItem['scope']): MemoryCategory {
  switch (scope) {
    case 'preferences':
      return 'preference';
    case 'projects':
      return 'project';
    case 'organization':
      return 'contact';
    default:
      return 'fact';
  }
}

function writeDailyDigestFile(
  dateStr: string,
  candidates: ExtractedMemoryCandidate[],
  memoriesDir?: string
): string | undefined {
  const dir = memoriesDir || getDefaultMemoriesDir();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = getDailyDigestPath(dateStr, dir);

  const grouped = new Map<MemoryCategory, ExtractedMemoryCandidate[]>();
  for (const cat of VALID_CATEGORIES) grouped.set(cat, []);
  for (const c of candidates) {
    grouped.get(c.category)?.push(c);
  }

  const lines: string[] = [
    `# Lark Daily Memory Digest — ${dateStr}`,
    '',
    `Generated at ${new Date().toISOString()}`,
    '',
  ];

  const labels: Record<MemoryCategory, string> = {
    preference: 'Preferences',
    project: 'Projects & Workspaces',
    fact: 'Personal & Environment Facts',
    contact: 'Contacts & Collaborators',
    routine: 'Routines & Schedules',
    reminder: 'Reminders & Commitments',
  };

  for (const [cat, label] of Object.entries(labels) as [MemoryCategory, string][]) {
    const items = grouped.get(cat) || [];
    if (items.length === 0) continue;
    lines.push(`## ${label}`, '');
    for (const item of items) {
      lines.push(`- ${item.content} _(confidence: ${item.confidence.toFixed(2)}, source: ${item.sourceType})_`);
    }
    lines.push('');
  }

  if (candidates.length === 0) {
    lines.push('_No new high-signal memories extracted for this date._', '');
  }

  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
  return filePath;
}

export async function extractDailyMemories(
  db: DatabaseSync = defaultDb,
  opts: ExtractDailyMemoriesOptions = {}
): Promise<DailyMemoryExtractFullResult> {
  const ctx = scanSources(db, opts);
  let candidates: ExtractedMemoryCandidate[] = [];
  let usedLlm = false;

  const shouldTryLlm = opts.useLlm !== undefined ? opts.useLlm : !isMemoryTestMode();
  if (shouldTryLlm && (ctx.messages.length > 0 || ctx.projects.length > 0 || ctx.homeCards.length > 0)) {
    try {
      const llmCandidates = await runAgyExtraction(ctx, ctx.preferences.activeModel);
      if (llmCandidates.length > 0) {
        candidates.push(...llmCandidates);
        usedLlm = true;
      }
    } catch {
      // Fall back cleanly to deterministic heuristic extractor
    }
  }

  // Always run deterministic heuristic extractor as fallback (or to supplement workspace/project facts)
  const heuristicCandidates = extractHeuristicFromContext(ctx);
  if (!usedLlm) {
    candidates = heuristicCandidates;
  } else {
    // Merge high-confidence workspace facts that LLM might omit
    for (const h of heuristicCandidates) {
      if (h.sourceType === 'workspace') {
        candidates.push(h);
      }
    }
  }

  const { saved, insertedCount, updatedCount, skippedCount } = deduplicateAndSave(db, candidates);

  // Skip ~/.lark/memories filesystem side-effect during :memory: vitest DB runs unless explicitly overridden
  let digestPath: string | undefined;
  const shouldWriteDigest =
    opts.writeDigest !== undefined ? opts.writeDigest : !isMemoryTestMode() || Boolean(opts.memoriesDir);
  if (shouldWriteDigest) {
    try {
      digestPath = writeDailyDigestFile(ctx.dateStr, candidates, opts.memoriesDir);
    } catch {
      // Non-fatal if filesystem is read-only
    }
  }

  writePreferencesToDb(db, { lastDailyMemoryAt: Date.now() });

  return {
    ok: true,
    date: ctx.dateStr,
    extractedCount: insertedCount + updatedCount,
    updatedCount,
    skippedCount,
    memories: saved,
    digestPath,
    usedLlm,
    summary: `Extracted ${insertedCount} new and ${updatedCount} updated memories (${skippedCount} duplicates skipped) for ${ctx.dateStr}.`,
    sourcesScanned: {
      messages: ctx.messages.length,
      homeCards: ctx.homeCards.length,
      scheduledTasks: ctx.scheduledTasks.length,
      projects: ctx.projects.length,
      notes: ctx.notes.length,
    },
  };
}

export interface ConsolidationResult {
  scanned: number;
  mergedCount: number;
  decayedCount: number;
}

/**
 * Cross-corpus consolidation: merge near-duplicate memories (by subject key or
 * token overlap), keep the strongest/most reinforced version, sum reinforcement,
 * and gently decay facts that have not been touched in a long time so stale
 * entries sink in retrieval without being lost.
 */
export function consolidateMemories(db: DatabaseSync = defaultDb): ConsolidationResult {
  const memories = loadExistingMemories(db).filter((m) => m.status !== 'rejected');
  const now = Date.now();
  const nowIso = new Date().toISOString();

  const clusters: MemoryItem[][] = [];
  for (const m of memories) {
    const mKey = m.subjectKey || inferSubjectKey(m.content, scopeToApproxCategory(m.scope));
    const mTokens = tokenSet(m.content);
    let placed = false;
    for (const cluster of clusters) {
      const rep = cluster[0];
      const rKey = rep.subjectKey || inferSubjectKey(rep.content, scopeToApproxCategory(rep.scope));
      if (mKey && rKey && mKey === rKey) {
        cluster.push(m);
        placed = true;
        break;
      }
      if (jaccardSimilarity(tokenSet(rep.content), mTokens) >= 0.82) {
        cluster.push(m);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push([m]);
  }

  let mergedCount = 0;
  let decayedCount = 0;

  for (const cluster of clusters) {
    if (cluster.length > 1) {
      const sorted = [...cluster].sort(
        (a, b) =>
          (b.importance ?? b.confidence ?? 0) - (a.importance ?? a.confidence ?? 0) ||
          (b.lastSeenAt || b.createdAt).localeCompare(a.lastSeenAt || a.createdAt)
      );
      const canon = sorted[0];
      const totalAccess = cluster.reduce((sum, m) => sum + (m.accessCount || 0), 0);
      const lastSeen = cluster.map((m) => m.lastSeenAt || m.createdAt).sort().slice(-1)[0];
      const maxImportance = Math.max(...cluster.map((m) => m.importance ?? m.confidence ?? 0.6));
      const keepAccepted = cluster.some((m) => m.status === 'accepted' && (m.confidence ?? 0.8) >= 0.7);
      persistMemory(db, {
        ...canon,
        importance: maxImportance,
        accessCount: totalAccess,
        lastSeenAt: lastSeen,
        status: keepAccepted ? 'accepted' : canon.status,
        updatedAt: nowIso,
      });
      for (const m of cluster) {
        if (m.id === canon.id) continue;
        persistMemory(db, { ...m, status: 'rejected', updatedAt: nowIso });
        mergedCount += 1;
      }
    }

    for (const m of cluster) {
      const importance = m.importance ?? m.confidence ?? 0.6;
      const ageDays = (now - Date.parse(m.lastSeenAt || m.createdAt)) / 86400000;
      if (m.status === 'accepted' && (m.accessCount || 0) === 0 && ageDays > 90 && importance > 0.2) {
        persistMemory(db, { ...m, importance: Math.max(0.15, importance * 0.6), updatedAt: nowIso });
        decayedCount += 1;
      }
    }
  }

  return { scanned: memories.length, mergedCount, decayedCount };
}

export async function maybeAutoExtractForTurn(
  db: DatabaseSync = defaultDb,
  threadId: string,
  userMsg: string,
  assistantMsg: string
): Promise<{ extracted: number; memories: MemoryItem[] }> {
  try {
    const prefs = readPreferencesFromDb(db);
    if (prefs.dailyMemoryAutoExtract === false) {
      return { extracted: 0, memories: [] };
    }

    const dateStr = normalizeDateStr();
    const candidates = extractHeuristicFromTurn(userMsg, assistantMsg, dateStr, threadId);
    if (candidates.length === 0) {
      return { extracted: 0, memories: [] };
    }

    const { saved, insertedCount, updatedCount } = deduplicateAndSave(db, candidates);
    if (insertedCount + updatedCount > 0) {
      writePreferencesToDb(db, { lastDailyMemoryAt: Date.now() });
    }
    return { extracted: insertedCount + updatedCount, memories: saved };
  } catch {
    return { extracted: 0, memories: [] };
  }
}
