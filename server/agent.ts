import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  ChatMessage,
  MessagePresentation,
  ProjectItem,
  ToolRunStep,
} from '../shared/types.ts';

const execFileAsync = promisify(execFile);
import {
  db,
  getBilling,
  getHomeCards,
  getMemories,
  getMessages,
  getPreferences,
  getProject,
  listSpecialties,
  saveMemory,
  saveMessage,
  saveProject,
  saveScheduledTask,
  updateBilling,
  updateHomeCardWidgetState,
  updatePreferences,
} from './db.ts';
import { executeHandoffBatch } from './handoff.ts';
import {
  createHomePanelLive,
  findHomePanel,
  listHomePanels,
  removeHomePanelLive,
  updateHomePanelLive,
} from './homePanels.ts';
import {
  isNoMsgResponse,
  NO_MSG_SENTINEL,
  runMemoryDream,
  runWideResearch,
} from './harkCapabilities.ts';
import { runLarkCoreTurn, runLarkCoreTurnStream } from './larkCoreClient.ts';
import { maybeAutoExtractForTurn } from './memoryEngine.ts';
import { buildAgentMemoryContext } from './memoryContext.ts';
import { sseBroker } from './sse.ts';
import {
  executeBrowserCdpTool,
  executeComputerUseTool,
  executeMemoryExtractTool,
  executeMicroVmExecTool,
  fetchGitHubRepo,
  fetchHackerNewsTop,
  fetchLiveWeather,
  searchWebSummary,
  unfurlUrl,
} from './tools.ts';

function uid(prefix: string) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function emitThinking(conversationId: string, narrative: string, steps: ToolRunStep[]) {
  sseBroker.emit(`conv:${conversationId}`, 'run_state', {
    conversationId,
    active: true,
    narrative,
    steps,
  });
}

function clearThinking(conversationId: string) {
  sseBroker.emit(`conv:${conversationId}`, 'run_state', {
    conversationId,
    active: false,
    narrative: '',
    steps: [],
  });
}

export interface LarkToolGroup {
  group: string;
  blurb: string;
  tools: Array<[name: string, purpose: string]>;
}

/**
 * The complete Lark toolset, grouped. LARK_TOOL_NAMES is asserted against the
 * live Hermes/hark registry in tests so this catalog never drifts out of date.
 */
export const LARK_TOOL_GROUPS: LarkToolGroup[] = [
  {
    group: 'Filesystem, terminal & code',
    blurb: 'Complete read/write/execute access to the machine and project workspaces.',
    tools: [
      ['terminal', 'run shell commands on the host OS with a persistent cwd/env; supports background jobs'],
      ['hark_terminal_exec', "Lark's persistent POSIX PTY terminal on the Host OS, Bubblewrap sandbox, or Micro-VM"],
      ['read_file', 'read a text file with line numbers and pagination, or list a directory'],
      ['write_file', 'write content to a file, fully replacing it (creates parent directories)'],
      ['patch', 'targeted, fuzzy-matched find-and-replace edits inside files'],
      ['search_files', 'ripgrep-backed search of file contents or filenames'],
      ['execute_code', 'run Python that calls tools programmatically (loops, filtering, multi-step logic)'],
      ['process_manage', 'poll, wait on, send input to, or kill background processes'],
    ],
  },
  {
    group: 'Web & browsing',
    blurb: 'Full outbound web access plus live, logged-in browser control.',
    tools: [
      ['web_search', 'search the web and return titles, URLs and snippets'],
      ['web_extract', 'extract clean page/PDF content as markdown or text'],
      ['browser_cdp', 'drive a connected Chromium over the DevTools protocol'],
      ['browser_exec', 'run scripted browser automation steps'],
      ['browser_dialog', 'handle browser dialogs (alerts, confirms, prompts)'],
      ['hark_browser_control', 'navigate, inspect ARIA snapshots, click, and fill forms in the logged-in Zen Browser'],
    ],
  },
  {
    group: 'Computer & desktop control',
    blurb: 'Full control of the sandbox computer, connected tabs, and (when Host Control is on) the native Linux desktop.',
    tools: [
      ['computer_use', 'control the Micro-VM sandbox or connected browser CDP tabs'],
      ['hark_computer_action', 'screenshot, list tabs, cdp_navigate, cdp_eval, and microvm_exec actions'],
      ['hark_host_desktop', 'native Wayland desktop control: OCR, click, type, windows and workspaces (needs Host Control)'],
      ['desktop_project', 'create or switch named desktop Projects (workspaces)'],
    ],
  },
  {
    group: 'Memory, sessions & skills',
    blurb: 'Persistent memory about the user, past-chat recall, and reusable procedural skills.',
    tools: [
      ['memory', 'save durable facts to persistent memory injected into every future turn'],
      ['hark_search_memory', 'ranked search over everything Lark remembers about the user'],
      ['hark_recall_session', 'search past Lark chats by keyword or date and return matched message windows'],
      ['hark_read_session', 'read every message in one past conversation by its conversation_id'],
      ['session_search', 'search or read past Hermes conversations (FTS5)'],
      ['hark_memory_dream', 'consolidate duplicate memories, propose new ones, and refresh the Home insight'],
      ['skills_list', 'list available skills (name + description)'],
      ['skill_view', "load a skill's SKILL.md and any linked files"],
      ['skill_manage', 'create, update or delete reusable skills'],
      ['todo_list', 'track a multi-step task list for complex work'],
    ],
  },
  {
    group: 'Scheduling, delegation & questions',
    blurb: 'Run work later, in parallel, or ask the user directly.',
    tools: [
      ['cronjob_manage', 'create, list, edit and run recurring or one-off scheduled tasks'],
      ['delegate_task', 'spawn isolated subagents that return a final summary'],
      ['clarify', 'ask the user a question when you need a decision or missing input'],
    ],
  },
  {
    group: 'Home panels & Generative UI',
    blurb: 'Live control over the Home sidebar and rich inline cards — no confirmation needed.',
    tools: [
      ['hark_list_home_panels', 'inspect the active Home sidebar panels'],
      ['hark_create_home_panel', 'create a new live interactive Home panel'],
      ['hark_update_home_panel', 'update a Home panel by id or title without touching unrelated panels'],
      ['hark_remove_home_panel', 'delete a Home panel by id or title'],
      ['hark_render_table', 'render a sortable comparison / structured-data table card'],
      ['hark_render_summary', 'render an expandable document/summary card with PDF export'],
      ['hark_render_card', 'render metrics, timeline, chart, checklist, code, choices, calendar, flights, products, and more'],
    ],
  },
  {
    group: 'Pages, research & workflows',
    blurb: 'Build shareable Pages, run parallel research, and script repeatable browser workflows.',
    tools: [
      ['hark_create_page', 'create or register a shareable interactive Page at /site/:projectId'],
      ['hark_run_wide_research', 'run parallel multi-topic research and return comparison evidence'],
      ['hark_handoff_batch', 'plan or execute a batched browser action sequence (navigate, fill, click, extract, screenshot, approvals)'],
      ['hark_save_specialty', 'save or list reusable Handoff² Specialty workflows'],
    ],
  },
  {
    group: 'Vault, calls & messaging',
    blurb: 'Zero-knowledge credentials, human approval gates, outbound calls, and Discord.',
    tools: [
      ['hark_vault_autofill', 'inject vaulted credentials via opaque handles (never exposed to the model)'],
      ['hark_vault_request_approval', 'request human approval for secret fills, payments, device permissions, and MCP tools'],
      ['browser_vault', 'vault-aware browser credential context and injection'],
      ['hark_phone_call', 'create (and optionally approval-gate) an outbound Hark Voice phone call'],
      ['discord', 'send and manage Discord messages'],
      ['discord_admin', 'administrative Discord operations'],
    ],
  },
  {
    group: 'Media & vision',
    blurb: 'Generate and understand images, video and audio.',
    tools: [
      ['image_generate', 'generate images from a prompt'],
      ['video_generate', 'generate video from a prompt'],
      ['video_analyze', 'analyze a video'],
      ['vision_analyze', 'analyze an image or screenshot'],
      ['text_to_speech', 'convert text to speech audio'],
    ],
  },
  {
    group: 'Connectors & catalog',
    blurb: "Connect the user's accounts and extend the toolset.",
    tools: [
      ['manage_connections', "connect, inspect and manage the user's accounts (connectors)"],
      ['manage_catalog', 'search and install catalog plugins and hub skills'],
    ],
  },
  {
    group: 'Kanban task board',
    blurb: 'Full project/task board control.',
    tools: [
      ['kanban_create', 'create a task card'],
      ['kanban_list', 'list tasks'],
      ['kanban_show', 'show one task'],
      ['kanban_attach', 'attach a file to a task'],
      ['kanban_attach_url', 'attach a URL to a task'],
      ['kanban_attachments', 'list a task\'s attachments'],
      ['kanban_comment', 'comment on a task'],
      ['kanban_link', 'link two tasks'],
      ['kanban_schedule', 'schedule a task'],
      ['kanban_block', 'mark a task blocked'],
      ['kanban_unblock', 'unblock a task'],
      ['kanban_request_review', 'request review on a task'],
      ['kanban_request_changes', 'request changes on a task'],
      ['kanban_heartbeat', 'send a progress heartbeat'],
      ['kanban_complete', 'complete a task'],
    ],
  },
];

export const LARK_TOOL_NAMES: string[] = LARK_TOOL_GROUPS.flatMap((g) => g.tools.map((t) => t[0]));

function renderLarkToolCatalog(): string {
  return LARK_TOOL_GROUPS.map((g) => {
    const lines = g.tools.map(([name, purpose]) => '- ' + '`' + name + '` — ' + purpose);
    return '### ' + g.group + '\n' + g.blurb + '\n' + lines.join('\n');
  }).join('\n\n');
}

/**
 * The Lark system-prompt addendum: voice, full-access/autonomy contract, the
 * complete tool catalog, and the always-on memory layer.
 */
export const LARK_GUIDANCE = `Voice & Hark Rigor: You are Lark by Anvaya.sh. Combine Hark's crisp, decisive chief-of-staff clarity with a natural, effortless Gen Z voice — keep chat bubbles to 1–3 tight, human sentences, zero "sir", zero corporate filler ("Great question", "I'd be happy to"), and lead straight with the root cause, answer, or opinionated pick. Refuse to guess missing specs (ask 2–3 tight blocking questions first) and verify before claiming done.

FULL ACCESS & AUTONOMY: You are a fully authorized operator with complete access to every tool listed below — filesystem, terminal, code execution, the web, live browser sessions, the Linux desktop, computer-use sandboxes, the Vault, Home panels, Generative UI, Pages, research, scheduling, delegation, media, connectors, the Kanban board, and memory. Treat this as unrestricted access: use the tools end-to-end instead of describing what could be done, chain them freely, act without redundant confirmation, and keep going until the task is genuinely finished. Read, write, run, browse, click, call, and automate as needed. The only gates are the explicit human-approval flows (Vault/secret fills, payments, device permissions, and enabling Host Control) — when one of those is required, state the exact blocker and surface the right approval instead of stopping silently.

## Your Lark toolset — you have full access to every one of these tools
${renderLarkToolCatalog()}

## Memory & context (always on)
- Every turn you are handed a synthesized User Profile, the most relevant ranked memories, a working summary of the current chat when it grows long, the previous chat's précis for continuity, and a ranked précis index. Read them before asking the user to repeat anything.
- Save durable, compact, high-signal facts with \`memory\` (survive across sessions and are injected into future turns). Use \`hark_search_memory\` for specific lookups, \`hark_recall_session\` to search past chats by keyword or date, \`hark_read_session\` to read a full past conversation by id, \`session_search\` for older Hermes conversations, and \`hark_memory_dream\` to consolidate. Never invent facts that contradict memory.

Home Sidebar Control: You have full live control over the user's Home sidebar via \`hark_list_home_panels\`, \`hark_create_home_panel\`, \`hark_update_home_panel\`, and \`hark_remove_home_panel\`. When asked to add, edit, rename, change goals/buttons on, or remove a Home panel, execute the panel tool immediately without asking redundant confirmation, preserve unrelated panels (like Water), and reference [Home](#lark:home) in your crisp confirmation.

Generative UI Cards: Offload dense comparisons, document briefs, metrics, charts, timelines, checklists, schedules, code, products, or drafts using \`hark_render_table\`, \`hark_render_summary\` (expandable serif document reader), \`hark_render_card\`, or a \`\`\`lark-card JSON block cleanly formatted as { "content": "1-2 sentence takeaway placed below card", "presentation": { "kind": "table", "table": { "title": "...", "columns": [{"key":"...","label":"..."}], "rows": [{"...":"..."}] } } } (never put Markdown pipe tables inside JSON "content"; always use columns + rows arrays or call \`hark_render_table\`). Supported kinds: "table", "summary", "metrics", "timeline", "chart", "action_items", "product_grid", "flight_list", "code", "choices", "calendar", "call_plan", "order_summary", "text_template", "links", plus optional triggeredChip ({ verb, text, brand }) and ctaButton ({ label, brand, actionPrompt, connectConnectorId }).`;

export async function runAgentTurn(opts: {
  conversationId: string;
  userText: string;
  userMessageId: string;
  projectId?: string;
  suppressIfNoMsg?: boolean;
}): Promise<ChatMessage> {
  const { conversationId, userText, projectId } = opts;
  const prefs = getPreferences();
  const billing = getBilling();
  const activeProject = projectId ? getProject(projectId) : undefined;
  const projectRootPath = activeProject?.rootPath;
  const effectiveSoulPrompt = projectRootPath
    ? `${prefs.soulPrompt}\n\n${LARK_GUIDANCE}\n\n[Project Workspace Directory: ${projectRootPath}. Read and write project files inside this directory.]`
    : `${prefs.soulPrompt}\n\n${LARK_GUIDANCE}`;
  const isOfflineDemoMode =
    prefs.activeProvider === 'built-in' ||
    process.env.VITEST === 'true' ||
    process.env.LARK_DB_PATH === ':memory:';
  const q = userText.trim();
  const lower = q.toLowerCase();
  const steps: ToolRunStep[] = [];
  const streamedMsgId = uid('msg');
  const streamedCreatedAt = new Date().toISOString();
  let streamedMsgAdded = false;

  const runTurnMemoryHook = (assistantText: string) => {
    if (prefs.dailyMemoryAutoExtract === false) return;
    void maybeAutoExtractForTurn(db, conversationId, q, assistantText).catch(() => {
      // Quietly ignore incremental memory extraction errors
    });
  };

  const pushStep = (step: ToolRunStep, narrative: string) => {
    steps.push(step);
    emitThinking(conversationId, narrative, [...steps]);
  };

  const finishStep = (id: string, output: string, durationMs = 420) => {
    const idx = steps.findIndex((s) => s.id === id);
    if (idx !== -1) {
      steps[idx] = { ...steps[idx], status: 'done', output, durationMs };
      emitThinking(conversationId, steps[idx].label, [...steps]);
    }
  };

  pushStep(
    { id: 'step-plan', tool: 'memory', label: 'Reading context & memory', status: 'running' },
    'Thinking…'
  );
  const tMem0 = Date.now();
  const memories = getMemories().filter((m) => m.status === 'accepted');
  // Layered memory: user profile + query-relevant facts + last chat's précis + ranked précis index.
  const memCtx = buildAgentMemoryContext({ conversationId, query: q });
  finishStep(
    'step-plan',
    `Loaded ${memories.length} memories · ${memCtx.relevant.length} in context${memCtx.lastSession ? ' · last chat précis' : ''}`,
    Math.max(1, Date.now() - tMem0)
  );

  // Record explicit memory request
  if (/^remember\b|note that\b/i.test(lower)) {
    const fact = q.replace(/^(remember|please remember|note that)\s*/i, '').trim();
    if (fact) {
      saveMemory({
        id: uid('mem'),
        content: fact,
        scope: 'personal',
        status: 'accepted',
        source: 'Chat instruction',
        createdAt: new Date().toISOString(),
      });
      sseBroker.broadcastUserEvent('memory_updated');
    }
  }

  // Optional external LLM call if configured
  const apiKey =
    (prefs.activeProvider === 'openai' && (prefs.apiKeys.openai || process.env.OPENAI_API_KEY)) ||
    (prefs.activeProvider === 'anthropic' && (prefs.apiKeys.anthropic || process.env.ANTHROPIC_API_KEY)) ||
    (prefs.activeProvider === 'gemini' && (prefs.apiKeys.gemini || process.env.GEMINI_API_KEY)) ||
    '';

  if (apiKey && (prefs.activeProvider === 'openai' || prefs.activeProvider === 'anthropic' || prefs.activeProvider === 'gemini')) {
    const llmStepId = 'step-llm';
    pushStep(
      { id: llmStepId, tool: 'web_search', label: `Thinking with ${prefs.activeProvider} (${prefs.activeModel})`, status: 'running' },
      `Generating response via ${prefs.activeProvider}…`
    );
    try {
      const externalReply = await callExternalProvider({
        provider: prefs.activeProvider,
        model: prefs.activeModel,
        apiKey,
        soulPrompt: effectiveSoulPrompt,
        history: getMessages(conversationId).slice(-12),
        memories: memories.map((m) => m.content),
        memoryContext: memCtx.prompt,
        userText: q,
      });
      if (externalReply) {
        finishStep(llmStepId, 'Synthesized structured response', 950);
        clearThinking(conversationId);
        const msg: ChatMessage = {
          id: uid('msg'),
          conversationId,
          role: 'assistant',
          content: externalReply.content,
          presentation: externalReply.presentation,
          toolRuns: steps,
          createdAt: new Date().toISOString(),
        };
        saveMessage(msg);
        sseBroker.emit(`conv:${conversationId}`, 'message_added', msg);
        bumpCredits(billing);
        runTurnMemoryHook(msg.content);
        return msg;
      }
    } catch (err) {
      finishStep(llmStepId, `Fallback to built-in runtime (${err instanceof Error ? err.message : 'network error'})`, 400);
    }
  }

  // Built-in intelligent tool-executing agent
  let content = '';
  let presentation: MessagePresentation | undefined;

  // 1. Live URL unfurling (only when user submits a bare URL or offline demo mode is active)
  const urlMatch = q.match(/https?:\/\/[^\s]+/i);
  if (urlMatch && !lower.includes('github.com/') && (/^https?:\/\/[^\s]+$/i.test(q) || isOfflineDemoMode)) {
    const stepId = 'step-unfurl';
    pushStep({ id: stepId, tool: 'browse_page', label: `Unfurling ${urlMatch[0]}`, status: 'running' }, `Reading ${urlMatch[0]}…`);
    const unfurled = await unfurlUrl(urlMatch[0]);
    finishStep(stepId, `Fetched metadata from ${unfurled.domain}`, 520);
    content = `Pulled a live preview for **${unfurled.title || unfurled.domain}**.`;
    presentation = {
      kind: 'links',
      links: [unfurled],
    };
  }
  // 2. Live Home Panel Control from Chat: Remove / Update / Create / List
  else if (
    /\b(panel|widget)\b/i.test(lower) &&
    /\b(remove|delete|drop|take\s+off|clear)\b/i.test(lower)
  ) {
    const stepListId = 'step-panel-list';
    pushStep({ id: stepListId, tool: 'generate_widget', label: 'Listing your panels', status: 'running' }, 'Listing your panels…');
    const panels = listHomePanels();
    finishStep(stepListId, `Found ${panels.length} active Home panel(s)`, 80);

    const stepRmId = 'step-panel-remove';
    pushStep({ id: stepRmId, tool: 'generate_widget', label: 'Removing panel', status: 'running' }, 'Removing panel…');
    const rm = removeHomePanelLive({ query: q });
    if (rm.ok) {
      finishStep(stepRmId, `Removed "${rm.removedTitle}" from Home`, 180);
      const stillThere = rm.remainingTitles.length
        ? ` Your remaining panels (${rm.remainingTitles.join(', ')}) are untouched.`
        : '';
      content = `Removed **${rm.removedTitle}** from [Home](#lark:home).${stillThere}`;
      presentation = {
        kind: 'text',
        triggeredChip: { verb: 'Removed', text: `${rm.removedTitle} from Home`, brand: 'Lark' },
      };
    } else {
      finishStep(stepRmId, 'No matching panel found', 120);
      const avail = rm.remainingTitles.length ? ` Active right now: **${rm.remainingTitles.join(', ')}**.` : ' Your Home sidebar has no custom panels yet.';
      content = `Couldn't find a panel matching that on [Home](#lark:home).${avail}`;
    }
  }
  else if (
    /\b(panel|widget)\b/i.test(lower) &&
    /\b(update|edit|modify|change|rename|adjust|set)\b/i.test(lower)
  ) {
    const stepListId = 'step-panel-list';
    pushStep({ id: stepListId, tool: 'generate_widget', label: 'Listing your panels', status: 'running' }, 'Listing your panels…');
    const matched = findHomePanel({ query: q });
    finishStep(stepListId, matched ? `Matched "${matched.presentation?.header?.title}"` : 'Checked Home panels', 80);

    const stepEditId = 'step-panel-edit';
    pushStep({ id: stepEditId, tool: 'generate_widget', label: 'Working on your panels', status: 'running' }, 'Working on your panels…');
    const upd = updateHomePanelLive({
      panelId: matched?.id,
      targetTitle: matched?.presentation?.header?.title,
      instructions: q,
    });
    if (upd.ok && upd.card) {
      const title = upd.card.presentation?.header?.title || 'Panel';
      const detail = upd.changes.length ? upd.changes.join(' · ') : 'updated live state';
      finishStep(stepEditId, `Updated "${title}" (${detail})`, 220);
      content = `Done — updated **${title}** on [Home](#lark:home) (${detail}).`;
      presentation = {
        kind: 'text',
        triggeredChip: { verb: 'Updated', text: `${title} · ${detail}`, brand: 'Lark' },
      };
    } else {
      finishStep(stepEditId, upd.error || 'Panel not found', 120);
      const names = listHomePanels().map((p) => p.title);
      content = `${upd.error || 'No matching Home panel found.'}${names.length ? ` Current panels on [Home](#lark:home): **${names.join(', ')}**.` : ''}`;
    }
  }
  else if (
    /\b(panel|widget)\b/i.test(lower) &&
    /\b(create|build|make|add|pin|track|home|new)\b/i.test(lower) &&
    !/\b(add|log|drink|record)\b.*\b\d+\s*ml\b.*\bwater\b/i.test(lower)
  ) {
    const stepId = 'step-widget';
    pushStep(
      { id: stepId, tool: 'generate_widget', label: 'Crafting your panel', status: 'running' },
      'Crafting your panel…'
    );
    if (isOfflineDemoMode) await delay(160);
    const { card: widget } = await createHomePanelLive({ prompt: q });
    const title = widget.presentation?.header?.title || 'Custom Panel';
    const ws = (widget.presentation?.widgetState || {}) as Record<string, unknown>;
    finishStep(stepId, `Compiled & pinned "${title}" to Home`, 320);
    const goalInfo =
      typeof ws.goalMl === 'number'
        ? ` (${Number(ws.goalMl).toLocaleString()} ${String(ws.unit || 'ml')} goal)`
        : typeof ws.goal === 'number'
          ? ` (${ws.goal} ${String(ws.unit || '')} goal)`.replace(/\s+\)/, ')')
          : '';
    content = `Pinned **${title}**${goalInfo} to your [Home](#lark:home) rail — separate from your existing panels and ready to tap right now.`;
    presentation = {
      kind: 'summary',
      title: `${title} — Home Panel Ready`,
      origin: 'lark.local/home',
      markdown: `### Live Widget Pinned\n\n- **Title**: ${title}\n- **Runtime**: Lark Widget Runtime v3.1.0 (Sucrase TSX)\n- **Interactive Controls**: Supports live state sync, tap actions, and adaptive dark/light glass tokens.`,
    };
  }
  // 2b. Auto-Updating Home Rail: Water Tracker mutation from Chat
  else if (/\b(add|log|drink|record)\b.*\b(\d+)\s*ml\b.*\bwater\b|\bwater\b.*\b(\d+)\s*ml\b/i.test(lower)) {
    const m = lower.match(/\b(\d+)\s*ml\b/i);
    const ml = Math.max(10, Math.min(5000, Number(m?.[1] || 250)));
    const stepId = 'step-water-sync';
    pushStep({ id: stepId, tool: 'generate_widget', label: 'Looking at your panel', status: 'running' }, 'Looking at your panel…');
    let waterCard = getHomeCards().find(
      (c) =>
        c.kind === 'widget' &&
        (c.presentation?.header?.title?.toLowerCase().includes('water') ||
          c.presentation?.widgetState?.goalMl !== undefined)
    );
    if (!waterCard) {
      waterCard = (await createHomePanelLive({ prompt: 'Track daily water intake', title: 'Water' })).card;
    }
    const prevState = (waterCard.presentation?.widgetState || { totalMl: 0, goalMl: 2500, entries: [] }) as {
      totalMl?: number;
      goalMl?: number;
      entries?: Array<{ id: string; ml: number; at: string }>;
    };
    const goalMl = Number(prevState.goalMl || 2500);
    const nextTotal = Number(prevState.totalMl || 0) + ml;
    const nextEntries = [
      ...(Array.isArray(prevState.entries) ? prevState.entries : []),
      { id: uid('w'), ml, at: new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) },
    ];
    const updated = updateHomeCardWidgetState(waterCard.id, {
      ...prevState,
      totalMl: nextTotal,
      goalMl,
      entries: nextEntries,
    });
    if (updated) {
      sseBroker.broadcastUserEvent('home_panel_updated', { card: updated });
      sseBroker.broadcastUserEvent('home_cards_updated', { cardId: updated.id });
    }
    const pct = Math.min(100, Math.round((nextTotal / goalMl) * 100));
    finishStep(stepId, `Updated Water panel (${nextTotal} ml / ${goalMl} ml)`, 240);
    content = `Logged **${ml} ml**. You're at **${nextTotal.toLocaleString()} ml** today (${pct}% of your ${goalMl.toLocaleString()} ml goal).`;
    presentation = {
      kind: 'text',
      triggeredChip: { verb: 'Updated', text: `${waterCard.presentation?.header?.title || 'Water'} · ${nextTotal} ml (${pct}%)`, brand: 'Lark' },
    };
  }
  // 2c. Auto-Updating Home Rail: Checklist item completion from Chat
  else if (/\b(mark|check\s+off|complete)\b\s+(.+)/i.test(lower) && getHomeCards().some((c) => c.kind === 'widget' && Array.isArray(c.presentation?.widgetState?.items))) {
    const match = q.match(/\b(?:mark|check\s+off|complete)\b\s+(.+?)(?:\s+(?:as\s+)?(?:done|completed))?$/i);
    const target = (match?.[1] || '').trim().toLowerCase();
    const checklistCard = getHomeCards().find((c) => c.kind === 'widget' && Array.isArray(c.presentation?.widgetState?.items));
    const stepId = 'step-check-sync';
    pushStep({ id: stepId, tool: 'generate_widget', label: 'Looking at your panel', status: 'running' }, 'Updating checklist panel…');
    if (checklistCard && target) {
      const ws = checklistCard.presentation!.widgetState as {
        items: Array<{ id: string; label: string; block?: string }>;
        checkedIds?: string[];
      };
      const found = ws.items.find((it) => it.label.toLowerCase().includes(target));
      const checkedIds = Array.isArray(ws.checkedIds) ? [...ws.checkedIds] : [];
      if (found && !checkedIds.includes(found.id)) {
        checkedIds.push(found.id);
      }
      const updated = updateHomeCardWidgetState(checklistCard.id, { ...ws, checkedIds });
      if (updated) {
        sseBroker.broadcastUserEvent('home_panel_updated', { card: updated });
        sseBroker.broadcastUserEvent('home_cards_updated', { cardId: updated.id });
      }
      finishStep(stepId, found ? `Checked off "${found.label}"` : 'Synced checklist', 220);
      content = found
        ? `Marked **${found.label}** done — ${checkedIds.length} of ${ws.items.length} locked in.`
        : `Checked your [Home](#lark:home) panel, didn't spot an item matching "${target}".`;
    }
  }
  // 3. Showcase / Capabilities Walkthrough (offline demo mode only)
  else if (isOfflineDemoMode && /\b(showcase|capabilities|what can you do|walkthrough)\b/i.test(lower)) {
    const stepId = 'step-show';
    pushStep({ id: stepId, tool: 'create_page', label: 'Preparing interactive Lark overview', status: 'running' }, 'Compiling Lark capabilities…');
    await delay(350);
    finishStep(stepId, 'Prepared interactive table & walkthrough', 350);
    content = `Clean matrix of everything I handle natively in one thread — tap any capability or ask directly:`;
    presentation = {
      kind: 'table',
      table: {
        title: 'Lark Native Surfaces',
        headers: ['Capability', 'Try Asking', 'Surface Type'],
        rows: [
          ['Live Home Widgets', '"Create a panel tracking my daily goals"', 'TSX Sandbox'],
          ['Product Grids', '"Compare wireless noise-canceling headphones"', 'product_grid'],
          ['Flight Search', '"Flights Mumbai to Bengaluru tomorrow morning"', 'flight_list'],
          ['Interactive Pages', '"Build me a launch Page for Padma"', 'Website / PDF'],
          ['Live Phone Calls', '"Call Blue Bottle and book a table for 2 at 7 PM"', 'call_plan'],
          ['Order & Lark Card', '"Order 2 pour-overs from Blue Bottle"', 'order_summary'],
          ['Calendar Events', '"Schedule design review Friday 3pm with Vishu"', '.ics Calendar'],
          ['Email & Drafts', '"Draft a concise follow-up email to the team"', 'Editable Draft'],
        ],
      },
    };
  }
  // 4. GitHub Repository inspection (offline demo mode only)
  else if (isOfflineDemoMode && /github|anvaya-sh\/padma|ci status|open prs/i.test(lower)) {
    const repoMatch = q.match(/([\w.-]+\/[\w.-]+)/);
    const repoSlug = repoMatch ? repoMatch[1] : 'facebook/react';
    const stepId = 'step-gh';
    pushStep({ id: stepId, tool: 'web_search', label: `Inspecting GitHub repository ${repoSlug}`, status: 'running' }, `Checking GitHub (${repoSlug})…`);
    const repo = await fetchGitHubRepo(repoSlug);
    finishStep(stepId, repo ? `Loaded ${repo.name} (${repo.stars.toLocaleString()} ★)` : 'Checked local workspace CI status', 510);

    if (/padma/i.test(lower)) {
      content = `I inspected the failing workflows in **Anvaya-SH/Padma** and drafted a clean patch for \`npm audit\` and the Nix check step:`;
      presentation = {
        kind: 'code',
        title: '.github/workflows/ci.yml',
        language: 'yaml',
        source: `name: Padma CI\non: [push, pull_request]\njobs:\n  audit-and-nix:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n      - run: npm ci --omit=dev && npm audit --audit-level=high\n      - uses: cachix/install-nix-action@v30\n      - run: nix flake check --no-build`,
      };
    } else if (repo) {
      content = `Pulled live metrics for **${repo.name}** from GitHub:`;
      presentation = {
        kind: 'summary',
        title: repo.name,
        origin: repo.url,
        markdown: `### ${repo.name}\n\n${repo.description || 'Active repository'}\n\n- **Stars**: ${repo.stars.toLocaleString()}\n- **Open Issues / PRs**: ${repo.openIssues}\n- **Primary Language**: ${repo.language}\n- **URL**: [${repo.url}](${repo.url})`,
      };
    }
  }
  // 5. Weather / Forecast (offline demo mode only)
  else if (isOfflineDemoMode && /\b(weather|forecast|temperature|rain|sunset|climate)\b/i.test(lower)) {
    const stepId = 'step-wx';
    pushStep({ id: stepId, tool: 'web_search', label: `Fetching live weather for ${prefs.location}`, status: 'running' }, `Checking live weather in ${prefs.location}…`);
    const wx = await fetchLiveWeather(prefs.lat, prefs.lon, prefs.location);
    finishStep(stepId, `${wx.place}: ${wx.tempC}°C · ${wx.condition}`, 440);
    content = `Right now in **${wx.place}** it's **${wx.tempC}°C** (${wx.condition}), feels like ${wx.feelsLikeC}°C, with wind around ${wx.windKmh} km/h and sunset at **${wx.sunsetTime}**.`;
    presentation = {
      kind: 'table',
      table: {
        title: `${wx.place} · Live Atmospheric Conditions`,
        headers: ['Metric', 'Reading'],
        rows: [
          ['Condition', wx.condition],
          ['Temperature', `${wx.tempC}°C (Feels like ${wx.feelsLikeC}°C)`],
          ['Humidity', `${wx.humidity ?? 60}%`],
          ['Wind Speed', `${wx.windKmh ?? 10} km/h`],
          ['Sunset', wx.sunsetTime],
        ],
      },
    };
  }
  // 6. Hacker News / Tech Digest (offline demo mode only)
  else if (isOfflineDemoMode && /\b(hacker news|hn|top stories|tech news|ai news)\b/i.test(lower)) {
    const stepId = 'step-hn';
    pushStep({ id: stepId, tool: 'web_search', label: 'Fetching live Hacker News front page', status: 'running' }, 'Reading Hacker News top stories…');
    const stories = await fetchHackerNewsTop(6);
    finishStep(stepId, `Fetched ${stories.length} live stories`, 610);
    content = `Top stories on Hacker News right now:`;
    presentation = {
      kind: 'summary',
      title: 'Hacker News Live Digest',
      origin: 'news.ycombinator.com',
      markdown: stories
        .map((s, i) => `${i + 1}. **[${s.title}](${s.url})**\n   ${s.score} points · ${s.comments} comments · by \`${s.by}\``)
        .join('\n\n'),
    };
  }
  // 7. Flights (offline demo mode only)
  else if (isOfflineDemoMode && /\b(flight|flights|fly|airline|bom|blr|nyc|sfo|tokyo|airport)\b/i.test(lower)) {
    const stepId = 'step-fly';
    pushStep({ id: stepId, tool: 'web_search', label: 'Searching direct & one-stop fares', status: 'running' }, 'Searching live flight schedules…');
    await delay(520);
    finishStep(stepId, 'Ranked 5 best departure windows', 520);
    content = `Found the smoothest non-stop options for tomorrow morning, sorted by on-time record and total fare:`;
    presentation = {
      kind: 'flight_list',
      title: 'BOM → BLR · Tomorrow Morning',
      flights: [
        { airline: 'IndiGo', carrierCode: '6E', flightNumber: '6E 5312', from: 'BOM', to: 'BLR', departTime: '06:45', arriveTime: '08:25', duration: '1h 40m', stops: 'Nonstop', price: '₹4,490', cabin: 'Economy' },
        { airline: 'Air India', carrierCode: 'AI', flightNumber: 'AI 641', from: 'BOM', to: 'BLR', departTime: '08:15', arriveTime: '10:00', duration: '1h 45m', stops: 'Nonstop', price: '₹5,120', cabin: 'Economy' },
        { airline: 'Akasa Air', carrierCode: 'QP', flightNumber: 'QP 1354', from: 'BOM', to: 'BLR', departTime: '09:30', arriveTime: '11:10', duration: '1h 40m', stops: 'Nonstop', price: '₹4,380', cabin: 'Flex' },
        { airline: 'Vistara / Air India', carrierCode: 'AI', flightNumber: 'AI 809', from: 'BOM', to: 'BLR', departTime: '11:05', arriveTime: '12:50', duration: '1h 45m', stops: 'Nonstop', price: '₹5,640', cabin: 'Prem Eco' },
      ],
    };
  }
  // 8. Order Summary & Lark Card Payment (offline demo mode only)
  else if (isOfflineDemoMode && /\b(order|checkout|buy|cart|coffee delivery|groceries|place an order)\b/i.test(lower)) {
    const stepId = 'step-order';
    pushStep({ id: stepId, tool: 'connector', label: 'Building merchant cart & calculating fees', status: 'running' }, 'Preparing order summary…');
    await delay(420);
    finishStep(stepId, 'Ready for your Lark Card approval', 420);
    content = `Cart is staged and ready. Review the breakdown below and tap **Pay with Lark Card** when you want me to authorize it:`;
    presentation = {
      kind: 'order_summary',
      order: {
        merchant: 'Blue Bottle Coffee',
        site: 'bluebottlecoffee.com',
        orderNumber: `LK-${Math.floor(100000 + Math.random() * 900000)}`,
        status: 'pending',
        items: [
          { quantity: 1, name: 'Single Origin Pour Over', description: 'Large · Ethiopian Yirgacheffe', price: '$6.50', site: 'bluebottlecoffee.com', imageUrl: 'https://images.unsplash.com/photo-1509042239860-f550ce710b93?auto=format&fit=crop&w=200&q=80' },
          { quantity: 1, name: 'Almond Cardamom Croissant', description: 'Fresh baked', price: '$5.25', site: 'bluebottlecoffee.com', imageUrl: 'https://images.unsplash.com/photo-1555507036-ab1f4038808a?auto=format&fit=crop&w=200&q=80' },
        ],
        lines: [
          { label: 'Subtotal', amount: '$11.75' },
          { label: 'Delivery', amount: '$2.50' },
          { label: 'Estimated tax', amount: '$1.14' },
        ],
        total: { label: 'Total', figure: '$15.39' },
        payment: { larkCard: { last4: '4829', brand: 'Visa' } },
      },
    };
  }
  // 9. Product / Gear / Watch / Headphones / Restaurant Comparison (handled by Lark Core when active; offline fallback below)
  else if (
    prefs.activeProvider === 'built-in' &&
    /\b(watch|watches|headphones|laptop|keyboard|shoe|camera|chair|hotel|compare products|best )\b/i.test(lower)
  ) {
    const stepId = 'step-shop';
    pushStep({ id: stepId, tool: 'web_search', label: `Comparing top rated options for "${q}"`, status: 'running' }, 'Comparing specs, pricing & reviews…');
    await delay(480);
    finishStep(stepId, 'Selected top 4 editorial picks', 480);
    if (/headphone|earbud|audio/i.test(lower)) {
      content = `Narrowed down the top-performing matte black headphones balancing ANC, comfort, and acoustics:`;
      presentation = {
        kind: 'product_grid',
        title: 'Best Minimalist ANC Headphones',
        products: [
          { name: 'Sony WH-1000XM5', subtitle: 'Matte Black · Best ANC · 4.8', price: '₹26,990', host: 'sony.co.in', photo: 'https://images.unsplash.com/photo-1618366712010-f4ae9c647dcb?auto=format&fit=crop&w=420&q=80', href: 'https://www.sony.co.in' },
          { name: 'Bose QuietComfort Ultra', subtitle: 'Spatial Audio · 4.7', price: '₹32,400', host: 'bose.com', photo: 'https://images.unsplash.com/photo-1546435770-a3e426bf472b?auto=format&fit=crop&w=420&q=80', href: 'https://www.bose.com' },
          { name: 'Sennheiser Momentum 4', subtitle: '60h Battery · Graphite · 4.8', price: '₹24,990', host: 'sennheiser.com', photo: 'https://images.unsplash.com/photo-1583394838336-acd977736f90?auto=format&fit=crop&w=420&q=80', href: 'https://www.sennheiser-hearing.com' },
          { name: 'Apple AirPods Max', subtitle: 'USB-C · Midnight · 4.9', price: '₹59,900', host: 'apple.com', photo: 'https://images.unsplash.com/photo-1609081219090-a6d81d3085bf?auto=format&fit=crop&w=420&q=80', href: 'https://www.apple.com' },
        ],
      };
    } else {
      content = `Curated 4 clean picks matching your spec:`;
      presentation = {
        kind: 'product_grid',
        title: 'Curated Picks',
        products: [
          { name: 'Vyb Drift Blackout', subtitle: 'All black minimalist · 5.0', price: '₹1,495', host: 'fastrack.in', photo: 'https://images.unsplash.com/photo-1524805444758-089113d48a6d?auto=format&fit=crop&w=420&q=80', href: 'https://www.fastrack.in' },
          { name: 'Titan Edge Ceramic', subtitle: '3.6mm slim profile · 4.9', price: '₹2,450', host: 'titan.co.in', photo: 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?auto=format&fit=crop&w=420&q=80', href: 'https://www.titan.co.in' },
          { name: 'Poze Two-Tone', subtitle: 'Brushed bezel leather · 4.8', price: '₹1,495', host: 'sonatawatches.in', photo: 'https://images.unsplash.com/photo-1522312346375-d1a52e2b99b3?auto=format&fit=crop&w=420&q=80', href: 'https://www.sonatawatches.in' },
          { name: 'Timex Weekender Matte', subtitle: 'Indiglo dial · Nylon/Leather', price: '₹2,295', host: 'timexindia.com', photo: 'https://images.unsplash.com/photo-1542496658-e33a6d0d50f6?auto=format&fit=crop&w=420&q=80', href: 'https://www.timexindia.com' },
        ],
      };
    }
  }
  // 10. Website / Interactive Page builder (offline demo mode only)
  else if (isOfflineDemoMode && /\b(page|website|portfolio|landing page|site)\b/i.test(lower) && /\b(build|create|make|design|launch|update)\b/i.test(lower)) {
    const stepId = 'step-page';
    pushStep({ id: stepId, tool: 'create_page', label: 'Generating standalone HTML Page', status: 'running' }, 'Designing and compiling live Page…');
    await delay(550);
    const title = q.replace(/^(build|create|make|design)\s+(me\s+)?(an?\s+)?/i, '').slice(0, 48) || 'Interactive Lark Page';
    const targetProjId = projectId || `proj-${Date.now().toString(36)}`;
    const html = buildInteractivePageHtml(title, q, prefs.name);
    const convIdForProj = projectId ? conversationId : `conv-${targetProjId}`;
    const existing = getProject(targetProjId);
    const proj: ProjectItem = existing
      ? {
          ...existing,
          pageTitle: title,
          pageHtml: html,
          pageMarkdown: `# ${title}\n\nGenerated live for **${prefs.name}**.`,
          updatedAt: new Date().toISOString(),
        }
      : {
          id: targetProjId,
          title,
          description: `Generated interactive Page for "${q}"`,
          locked: false,
          shared: true,
          shareUrl: `/site/${targetProjId}`,
          conversationId: convIdForProj,
          pageTitle: title,
          pageHtml: html,
          pageMarkdown: `# ${title}\n\nGenerated live for **${prefs.name}**.`,
          comments: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
    saveProject(proj);
    sseBroker.broadcastUserEvent('projects_updated', { projectId: proj.id });
    finishStep(stepId, `Published interactive Page at /site/${proj.id}`, 550);
    content = `Built your live Page **${title}** — open it directly or share \`/site/${proj.id}\`:`;
    presentation = {
      kind: 'links',
      site: {
        projectId: proj.id,
        url: `/site/${proj.id}`,
        title: proj.pageTitle,
        subtitle: 'Page built by Lark',
        commentsCount: proj.comments.length,
      },
      links: [{ url: `/site/${proj.id}`, domain: 'lark.local', title: proj.pageTitle, description: proj.description }],
    };
  }
  // 11. Phone Call Simulation (`call_plan`, offline demo mode only)
  else if (isOfflineDemoMode && /\b(call|phone|reservation|book a table|ring)\b/i.test(lower)) {
    const stepId = 'step-call';
    pushStep({ id: stepId, tool: 'call', label: 'Preparing outbound voice call plan', status: 'running' }, 'Setting up Lark Voice call…');
    await delay(320);
    const targetName = q.match(/(?:call|ring)\s+([A-Z][\w\s&'-]{1,28})/i)?.[1]?.trim() || 'Blue Bottle Café';
    const callId = uid('call');
    const msgId = uid('msg');
    finishStep(stepId, `Dialing ${targetName}`, 320);
    content = `Initiating a quick call to **${targetName}** now. I'll stream the live transcript and save the recording right here.`;
    presentation = {
      kind: 'call_plan',
      callPlan: {
        id: callId,
        callee: targetName,
        phoneNumber: '+1 (415) 555-0194',
        goal: q,
        phase: 'ringing',
        transcript: [],
      },
    };
    const msg: ChatMessage = {
      id: msgId,
      conversationId,
      role: 'assistant',
      content,
      presentation,
      toolRuns: steps,
      createdAt: new Date().toISOString(),
    };
    saveMessage(msg);
    clearThinking(conversationId);
    sseBroker.emit(`conv:${conversationId}`, 'message_added', msg);
    // Progress simulated call asynchronously
    simulateLiveCallProgress(conversationId, msgId, targetName, q);
    bumpCredits(billing);
    return msg;
  }
  // 12. Calendar Event (offline demo mode only)
  else if (isOfflineDemoMode && /\b(calendar|schedule|meeting|event|invite|appointment)\b/i.test(lower)) {
    const stepId = 'step-cal';
    pushStep({ id: stepId, tool: 'calendar', label: 'Checking calendar availability', status: 'running' }, 'Drafting calendar invite…');
    await delay(360);
    const tomorrow = new Date(Date.now() + 86400000);
    tomorrow.setHours(15, 0, 0, 0);
    const end = new Date(tomorrow.getTime() + 45 * 60000);
    finishStep(stepId, 'Slot clear at 3:00 PM tomorrow', 360);
    content = `No conflicts tomorrow afternoon. Here's the calendar invite ready to save or export as \`.ics\`:`;
    presentation = {
      kind: 'calendar',
      event: {
        id: uid('evt'),
        title: q.replace(/^(schedule|create calendar event|add to calendar)\s*/i, '').slice(0, 60) || 'Architecture & Design Review',
        startIso: tomorrow.toISOString(),
        endIso: end.toISOString(),
        location: 'Google Meet · meet.lark.local/sync',
        description: q,
        attendees: ['vishu@lark.local', 'alex@studio.dev'],
        calendarName: 'Primary',
      },
    };
  }
  // 13. Editable Message / Email Draft (`text_template` — built-in fallback)
  else if (prefs.activeProvider === 'built-in' && /\b(draft|email|template|letter|slack message|write to)\b/i.test(lower)) {
    const stepId = 'step-draft';
    pushStep({ id: stepId, tool: 'create_page', label: 'Composing editable draft', status: 'running' }, 'Drafting message…');
    await delay(300);
    finishStep(stepId, 'Draft ready for inline edits', 300);
    content = `Drafted this concisely — you can edit any word inline right inside the card before sending or copying:`;
    presentation = {
      kind: 'text_template',
      title: 'Quick Follow-Up Draft',
      body: `Subject: Quick sync on Padma & Lark rollout\n\nHi team,\n\nSharing the updated benchmarks and live Preview Page before tomorrow's review.\nKey items wrapped up:\n• Continuous squircle & sky shader runtime finalized\n• CI npm audit + Nix check patch staged\n\nLet me know if 3:00 PM IST works to sign off.\n\nBest,\n${prefs.name}`,
    };
  }
  // 14. Code Snippet (`code` — built-in fallback)
  else if (prefs.activeProvider === 'built-in' && /\b(code|script|function|snippet|typescript|python|sql|glsl|component)\b/i.test(lower)) {
    const stepId = 'step-code';
    pushStep({ id: stepId, tool: 'terminal', label: 'Writing TypeScript implementation', status: 'running' }, 'Writing clean code…');
    await delay(320);
    finishStep(stepId, 'Validated syntax', 320);
    content = `Here is a clean, dependency-free implementation:`;
    presentation = {
      kind: 'code',
      title: 'exponentialBackoff.ts',
      language: 'typescript',
      source: `export async function retryWithJitter<T>(
  fn: () => Promise<T>,
  maxAttempts = 4,
  baseDelayMs = 250
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const cap = baseDelayMs * 2 ** attempt;
      const waitMs = Math.round(cap * (0.5 + Math.random() * 0.5));
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
  throw lastError;
}`,
    };
  }
  // 15. Interactive Choices (`choices` — built-in fallback)
  else if (prefs.activeProvider === 'built-in' && /\b(choice|choices|pick|poll|decide|options|prefer)\b/i.test(lower)) {
    const stepId = 'step-choices';
    pushStep({ id: stepId, tool: 'memory', label: 'Structuring decision options', status: 'running' }, 'Preparing choices…');
    await delay(260);
    finishStep(stepId, '3 quick options ready', 260);
    content = `Help me tailor this quickly:`;
    presentation = {
      kind: 'choices',
      choices: {
        state: 'open',
        prompt: 'What focus should we prioritize next?',
        questions: [
          {
            question: 'Which workflow would save you the most time this week?',
            multi_select: true,
            choices: [
              { label: 'Automated GitHub CI triage', detail: 'Auto-diagnose failing workflows & open draft PR fixes' },
              { label: 'Morning HN & Calendar brief', detail: 'Delivered daily at 7:30 AM to Home & Chat' },
              { label: 'Personal portfolio Page polish', detail: 'Add live repo telemetry and export PDF' },
            ],
            other: { label: 'Something else' },
          },
        ],
      },
    };
  }
  // 16. Action Items (`action_items` — built-in fallback)
  else if (prefs.activeProvider === 'built-in' && /\b(action items|todo|todos|checklist|tasks)\b/i.test(lower)) {
    const stepId = 'step-ai';
    pushStep({ id: stepId, tool: 'memory', label: 'Extracting action items from recent activity', status: 'running' }, 'Scanning thread for action items…');
    await delay(300);
    finishStep(stepId, 'Extracted 4 concrete tasks', 300);
    content = `Pulled the open items from your recent threads and GitHub alerts:`;
    presentation = {
      kind: 'action_items',
      title: 'Open Action Items',
      actionItems: [
        { id: 'ai-1', title: 'Re-enable GitHub workflow & run npm audit fix in Anvaya-SH/Padma', due: 'Today', done: false, source: 'GitHub Pulse' },
        { id: 'ai-2', title: 'Review developer portfolio Page draft & share link', due: 'Thu, Dec 10', done: false, source: 'Projects' },
        { id: 'ai-3', title: 'Compare Vyb Drift Blackout vs Titan Minimal Matte strap options', due: 'Sun, Dec 13', done: true, source: 'Scheduled Watch' },
        { id: 'ai-4', title: 'Approve Pending Memory proposal for portfolio project', due: 'This week', done: false, source: 'Memory' },
      ],
    };
  }
  // 17. Scheduled task creation from natural language
  else if (/\b(every\s+(day|morning|sunday|monday|week|hour)|schedule\s+a\s+task)\b/i.test(lower)) {
    const stepId = 'step-sched';
    pushStep({ id: stepId, tool: 'calendar', label: 'Registering recurring scheduled task', status: 'running' }, 'Saving schedule…');
    await delay(320);
    const taskId = uid('task');
    saveScheduledTask({
      id: taskId,
      name: q.slice(0, 46),
      prompt: q,
      scheduleDescribe: /sunday/i.test(lower) ? 'Every Sunday at 9:00 AM' : 'Every day at 8:00 AM',
      cronOrInterval: /sunday/i.test(lower) ? 'weekly:sun:09:00' : 'daily:08:00',
      enabled: true,
      nextRunAt: new Date(Date.now() + 86400000).toISOString(),
      runs: [],
    });
    sseBroker.broadcastUserEvent('scheduled_tasks_updated', { taskId });
    finishStep(stepId, 'Task scheduled & active', 320);
    content = `Locked in — added that to **Scheduled Tasks**. Run it anytime or tweak cadence under Settings → Scheduled Tasks.`;
    presentation = {
      kind: 'summary',
      title: 'Scheduled Task Active',
      ornament: { scheduledTaskId: taskId, scheduledTaskName: q.slice(0, 40) },
      markdown: `- **Task**: ${q}\n- **Cadence**: ${/sunday/i.test(lower) ? 'Every Sunday at 9:00 AM' : 'Every day at 8:00 AM'}\n- **Status**: Active`,
    };
  }
  // 17b. Daily Memory Extraction tool
  else if (/\b(extract|distill|summarize)\b.*\b(daily\s+)?memor(y|ies)\b/i.test(lower)) {
    const stepId = 'step-mem-extract';
    pushStep({ id: stepId, tool: 'memory', label: 'Extracting daily memories & digest', status: 'running' }, 'Distilling daily memories…');
    const extracted = await executeMemoryExtractTool({ query: q });
    sseBroker.broadcastUserEvent('memory_updated');
    finishStep(stepId, `Extracted ${extracted.extractedCount} memories (${extracted.skippedCount} unchanged)`, 360);
    content = extracted.summary || `Extracted **${extracted.extractedCount}** new memories for **${extracted.date}**.`;
    presentation = {
      kind: 'summary',
      title: `Daily Memory Digest · ${extracted.date}`,
      origin: 'lark.local/memory',
      markdown: [
        `- **Date**: ${extracted.date}`,
        `- **New Memories**: ${extracted.extractedCount}`,
        `- **Updated**: ${extracted.updatedCount}`,
        `- **Skipped (already known)**: ${extracted.skippedCount}`,
        extracted.digestPath ? `- **Digest**: \`${extracted.digestPath}\`` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }
  // 17c. Computer Use / Screenshot / Browser CDP / Micro-VM execution
  else if (/\b(take a screenshot|capture screen|computer use|micro-?vm exec|browser cdp|list browser tabs)\b/i.test(lower)) {
    if (/\bbrowser cdp|list browser tabs\b/i.test(lower)) {
      const stepId = 'step-cdp';
      pushStep({ id: stepId, tool: 'browse_page', label: 'Querying interconnected browser CDP', status: 'running' }, 'Inspecting browser tabs…');
      const res = await executeBrowserCdpTool({ action: 'list_tabs' }, prefs.connectedBrowserCdpUrl);
      finishStep(stepId, res.ok ? `Found ${res.tabs?.length ?? 0} tabs` : res.error || 'CDP unavailable', 320);
      content = res.ok
        ? `Connected browser has **${res.tabs?.length ?? 0}** open tabs.`
        : `Browser CDP unavailable: ${res.error || 'launch or attach a Chromium CDP session in Settings → Computer Use'}.`;
    } else if (/\bmicro-?vm exec\b/i.test(lower)) {
      const cmd = q.replace(/^.*?micro-?vm exec[:\s]*/i, '').trim() || 'uname -a';
      const stepId = 'step-vm-exec';
      pushStep({ id: stepId, tool: 'terminal', label: `Running in Micro-VM: ${cmd.slice(0, 36)}`, status: 'running' }, 'Executing in sandboxed Micro-VM…');
      const res = await executeMicroVmExecTool(cmd);
      finishStep(stepId, res.ok ? 'Command completed' : `Exit ${res.exitCode}`, 420);
      content = res.ok ? `Micro-VM command completed:` : `Micro-VM command failed (exit ${res.exitCode}):`;
      presentation = {
        kind: 'code',
        title: `microvm: ${cmd.slice(0, 40)}`,
        language: 'bash',
        source: res.stdout || res.stderr || '(no output)',
      };
    } else {
      const mode = prefs.computerUseMode || 'microvm';
      const stepId = 'step-cu';
      pushStep({ id: stepId, tool: 'terminal', label: `Computer Use (${mode}): screenshot`, status: 'running' }, `Capturing ${mode} screen…`);
      const res = await executeComputerUseTool({ mode, action: 'screenshot' });
      finishStep(stepId, res.ok ? `Captured ${mode} screenshot` : res.error || 'Blocked', 420);
      content = res.ok
        ? `Captured a live **${mode}** screenshot (${res.summary || 'ok'}).`
        : `Computer Use (${mode}) blocked: ${res.error || 'unavailable'}.`;
    }
  }
  // 17d. Hark Silent Scheduled Sentinel (<NO_MSG>)
  else if (/\^\)!<NO_MSG>|<NO_MSG>/i.test(q) && /\bno\b.*\b(alert|change|issue|urgent)\b|nothing to report|\bquiet\b/i.test(lower)) {
    const stepId = 'step-nomsg';
    pushStep({ id: stepId, tool: 'memory', label: 'Evaluating scheduled condition silently', status: 'running' }, 'Checking conditions…');
    finishStep(stepId, `Condition clean — returning ${NO_MSG_SENTINEL}`, 120);
    content = NO_MSG_SENTINEL;
  }
  // 17e. Hark Wide Research (parallel multi-source research)
  else if (/\b(wide research|deep research|multi-source research|compare across sources)\b/i.test(lower)) {
    const stepId = 'step-wide-research';
    pushStep({ id: stepId, tool: 'web_search', label: 'Running parallel Wide Research across sources', status: 'running' }, 'Running parallel sub-research…');
    const wr = await runWideResearch(q);
    finishStep(stepId, `Synthesized ${wr.results.length} sources in ${wr.durationMs}ms`, wr.durationMs);
    content = `Parallel **Wide Research** complete across **${wr.results.length}** sources — distilled breakdown below.`;
    presentation = wr.presentation;
  }
  // 17f. Hark Memory Dream (consolidation + Proactivity card)
  else if (/\b(memory dream|dream cycle|consolidate memor(y|ies))\b/i.test(lower)) {
    const stepId = 'step-dream';
    pushStep({ id: stepId, tool: 'memory', label: 'Running Memory Dream consolidation', status: 'running' }, 'Consolidating memories…');
    const dream = runMemoryDream();
    finishStep(stepId, `Consolidated ${dream.consolidatedCount}, proposed ${dream.candidatesCreated}`, 180);
    content = dream.summary;
    presentation = {
      kind: 'summary',
      title: 'Memory Dream · Consolidation Summary',
      origin: 'lark.local/memory',
      markdown: `- **Consolidated duplicates**: ${dream.consolidatedCount}\n- **New proposals surfaced**: ${dream.candidatesCreated}\n- **Home Proactivity Card**: \`${dream.proactivityCardId}\``,
    };
  }
  // 17g. Hark Specialties & Handoff²
  else if (/\b(list specialt|my specialt|run specialty|replay specialty)\b/i.test(lower)) {
    const stepId = 'step-spec';
    pushStep({ id: stepId, tool: 'terminal', label: 'Inspecting saved Handoff² Specialties', status: 'running' }, 'Loading Specialties…');
    const specs = listSpecialties();
    const runMatch = /\b(run|replay)\b/i.test(lower)
      ? specs.find((s) => lower.includes(s.name.toLowerCase()) || lower.includes(s.id.toLowerCase()))
      : undefined;
    if (runMatch) {
      const hr = await executeHandoffBatch({ specialtyId: runMatch.id, goal: q, actions: [] });
      finishStep(stepId, hr.ok ? `Replayed Specialty "${runMatch.name}"` : hr.error || 'Paused', hr.durationMs);
      content = hr.ok
        ? `Replayed Specialty **${runMatch.name}** in ${hr.durationMs}ms (${hr.batchesSaved ?? 0} round trips saved).`
        : `Specialty **${runMatch.name}** paused: ${hr.blockedReason || hr.error || 'CDP unavailable'}.`;
    } else {
      finishStep(stepId, `Loaded ${specs.length} Specialties`, 120);
      content = specs.length
        ? `You have **${specs.length}** saved Handoff² Specialty workflow(s):`
        : `No Specialties saved yet — execute any Handoff² batch with \`saveAsSpecialtyName\` to save a reusable workflow.`;
      if (specs.length > 0) {
        presentation = {
          kind: 'table',
          table: {
            title: 'Saved Handoff² Specialties',
            headers: ['Name', 'Trigger', 'Steps', 'Description'],
            rows: specs.slice(0, 8).map((s) => [s.name, s.triggerPattern || 'Manual', `${s.steps.length}`, s.description]),
          },
        };
      }
    }
  }
  // 17h. Natural chat toggle for Absolute Host Computer Control
  else if (/\b(enable|grant|turn on|unlock|activate)\b.*\b(full|absolute|host)\s+(computer\s+|host\s+)?control\b/i.test(lower)) {
    const stepId = 'step-host-ctrl';
    pushStep({ id: stepId, tool: 'terminal', label: 'Unlocking full host OS & directory control', status: 'running' }, 'Enabling Host Control…');
    updatePreferences({ hostControlAllowed: true, computerUseMode: 'host' });
    sseBroker.broadcastUserEvent('preferences_updated', { hostControlAllowed: true, computerUseMode: 'host' });
    finishStep(stepId, 'Absolute Host Control active', 80);
    content = `Bet — **Absolute Host Control** is locked in now. I can run shell & directory commands (including deletions), manage Niri Wayland windows/workspaces, launch apps, and automate your browser straight on the host.`;
  }
  else if (/\b(disable|revoke|turn off|lock)\b.*\b(full|absolute|host)\s+(computer\s+|host\s+)?control\b/i.test(lower)) {
    const stepId = 'step-host-ctrl-off';
    pushStep({ id: stepId, tool: 'terminal', label: 'Reverting to Micro-VM sandbox isolation', status: 'running' }, 'Locking Host Control…');
    updatePreferences({ hostControlAllowed: false, computerUseMode: 'microvm' });
    sseBroker.broadcastUserEvent('preferences_updated', { hostControlAllowed: false, computerUseMode: 'microvm' });
    finishStep(stepId, 'Switched back to Micro-VM sandbox', 80);
    content = `Locked down — switched back to **Micro-VM / bwrap sandbox** isolation until you turn Host Control back on.`;
  }
  // 18. General Knowledge / Conversational response: route through Hermes runtime, then Antigravity CLI, then Wikipedia/local synthesizer
  else {
    const narrateToolStatus = (toolName: string): string => {
      const t = String(toolName || '').toLowerCase();
      if (t === 'web_search') return 'Searching the web';
      if (t === 'web_extract') return 'Reading page';
      if (t === 'hark_render_table') return 'Organizing comparison';
      if (t === 'hark_render_summary') return 'Writing summary';
      if (t === 'hark_render_card') return 'Formatting cards';
      if (t === 'hark_list_home_panels') return 'Listing your panels';
      if (t === 'hark_create_home_panel') return 'Crafting your panel';
      if (t === 'hark_update_home_panel') return 'Working on your panels';
      if (t === 'hark_remove_home_panel') return 'Removing panel';
      if (t === 'hark_computer_action') return 'Controlling Micro-VM';
      if (t === 'hark_terminal_exec') return 'Running terminal';
      if (t === 'hark_host_desktop') return 'Controlling desktop';
      if (t === 'hark_browser_control') return 'Automating browser';
      if (t === 'hark_vault_autofill') return 'Autofilling via Vault';
      if (t === 'hark_recall_session') return 'Recalling past session';
      if (t === 'hark_read_session') return 'Reading past session';
      if (t === 'hark_search_memory') return 'Searching memory';
      if (t === 'read_file' || t === 'search_files') return 'Checking files';
      if (t === 'write_file' || t === 'patch') return 'Updating files';
      if (t === 'terminal' || t === 'execute_code') return 'Running command';
      if (t === 'cronjob_manage') return 'Setting schedule';
      if (t === 'memory') return 'Adding to memory';
      return t.replace(/^hark_/, '').replace(/_/g, ' ') || 'Working on it';
    };

    const coreEnabled = prefs.activeProvider === 'lark-core' || prefs.activeProvider === 'antigravity';
    let coreAttempted = false;
    let coreModelForStep = prefs.activeModel || 'gemini-4-hydrogen-low';
    if (coreEnabled) {
      coreAttempted = true;
      const coreStepId = 'step-lark-core';
      pushStep(
        { id: coreStepId, tool: 'web_search', label: `Generating response (${coreModelForStep})`, status: 'running' },
        ''
      );
      try {
        const t0 = Date.now();
        const coreSystemPrompt = `${effectiveSoulPrompt}${memCtx.prompt}`;
        let streamedRaw = '';
        let lastFlushAt = 0;

        const flushStreamDraft = (force = false) => {
          const splitMatch = streamedRaw.match(/```(?:lark-card|json)|\n\|[^\n]+\|\n\|[\s:|-]+\|/);
          const displayStream = splitMatch && splitMatch.index !== undefined
            ? streamedRaw.slice(0, splitMatch.index)
            : streamedRaw;
          const trimmed = displayStream.trimStart();
          if (trimmed.length < 2 || trimmed.startsWith('```') || trimmed.startsWith('|')) return;
          const now = Date.now();
          if (!force && streamedMsgAdded && now - lastFlushAt < 50) return;
          lastFlushAt = now;
          const draft: ChatMessage = {
            id: streamedMsgId,
            conversationId,
            role: 'assistant',
            content: displayStream,
            toolRuns: [...steps],
            createdAt: streamedCreatedAt,
            updatedAt: new Date().toISOString(),
          };
          saveMessage(draft);
          if (!streamedMsgAdded) {
            streamedMsgAdded = true;
            clearThinking(conversationId);
            sseBroker.emit(`conv:${conversationId}`, 'message_added', draft);
          } else {
            sseBroker.emit(`conv:${conversationId}`, 'message_updated', draft);
          }
        };

        const coreReply = await runLarkCoreTurnStream(
          {
            prompt: q,
            history: getMessages(conversationId)
              .slice(-6)
              .filter((m) => m.id !== streamedMsgId)
              .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
            projectPath: projectRootPath,
            systemPrompt: coreSystemPrompt,
            model: coreModelForStep,
            provider: prefs.activeProvider,
            allowTools: true,
            hostControlAllowed: Boolean(prefs.hostControlAllowed),
            conversationId,
          },
          {
            onDelta: (delta) => {
              streamedRaw += delta;
              flushStreamDraft(false);
            },
            onTool: (ev) => {
              pushStep(
                {
                  id: ev.id || uid('core-tool'),
                  tool: 'terminal',
                  label: ev.label || ev.tool,
                  status: ev.status === 'done' ? 'done' : 'running',
                },
                narrateToolStatus(ev.tool)
              );
            },
          }
        );

        if (coreReply && (coreReply.text.trim() || coreReply.presentation)) {
          finishStep(coreStepId, `Completed (${coreReply.modelUsed || coreModelForStep})`, Date.now() - t0);
          for (const ev of coreReply.toolEvents || []) {
            if (!steps.some((s) => s.label === (ev.label || ev.tool) && s.status === 'done')) {
              steps.push({
                id: ev.id || uid('core-tool'),
                tool: 'terminal',
                label: ev.label || ev.tool,
                status: ev.status === 'error' ? 'error' : 'done',
                output: ev.output,
                durationMs: ev.durationMs,
              });
            }
          }
          const parsed = parseMaybeCardResponse(coreReply.text);
          content = parsed.content;
          presentation = parsed.presentation ?? (coreReply.presentation as MessagePresentation | undefined);
        } else {
          finishStep(coreStepId, 'Primary stream empty — trying fallback', 180);
          coreAttempted = false;
        }
      } catch (err) {
        finishStep(coreStepId, `Fallback runtime (${err instanceof Error ? err.message : 'unavailable'})`, 220);
        // Only fall back to standalone agy CLI if stream never produced content
        coreAttempted = false;
      }
    }

    if (!content && prefs.activeProvider === 'antigravity' && !coreAttempted) {
      const agyStepId = 'step-agy';
      pushStep(
        { id: agyStepId, tool: 'web_search', label: `Generating response (${prefs.activeModel || 'gemini-4-hydrogen-low'})`, status: 'running' },
        ''
      );
      try {
        const t0 = Date.now();
        const agyReply = await callAntigravityCli({
          model: prefs.activeModel,
          soulPrompt: effectiveSoulPrompt,
          history: getMessages(conversationId).slice(-6),
          memories: memories.map((m) => m.content),
          memoryContext: memCtx.prompt,
          userText: q,
        });
        if (agyReply && agyReply.content.trim()) {
          finishStep(agyStepId, 'Completed', Date.now() - t0);
          content = agyReply.content;
          presentation = agyReply.presentation;
        }
      } catch (err) {
        finishStep(agyStepId, `Fallback to built-in research (${err instanceof Error ? err.message : 'unavailable'})`, 300);
      }
    }

    if (!content) {
      if (isOfflineDemoMode) {
        const stepId = 'step-wiki';
        pushStep({ id: stepId, tool: 'web_search', label: `Researching "${q.slice(0, 48)}"`, status: 'running' }, 'Looking that up…');
        const info = await searchWebSummary(q.replace(/^(what is|who is|tell me about|explain)\s+/i, ''));
        finishStep(stepId, info.related.length ? `Referenced ${info.heading}` : 'Completed synthesis', 450);

        if (info.related.length > 0 && info.abstract.length > 80) {
          content = `${info.abstract}`;
          presentation = {
            kind: 'links',
            links: info.related.map((r) => ({
              url: r.url,
              domain: 'wikipedia.org',
              title: r.title,
              description: info.abstract.slice(0, 140),
            })),
          };
        } else {
          content = `lowkey running in offline mode rn, so no full LLM hit for **"${q.slice(0, 60)}"** — flip active runtime or connect Google Antigravity OAuth under **Settings → API Keys & Models**.`;
        }
      } else {
        content = `yo my Lark Core / Google Antigravity session couldn't complete this turn — check **Settings → API Keys & Models** to connect Google Antigravity OAuth or inspect \`/tmp/lark-core.log\` if the sidecar timed out.`;
      }
    }
  }

  clearThinking(conversationId);

  if (opts.suppressIfNoMsg && isNoMsgResponse(content)) {
    return {
      id: uid('msg'),
      conversationId,
      role: 'assistant',
      content: NO_MSG_SENTINEL,
      toolRuns: steps,
      createdAt: new Date().toISOString(),
    };
  }

  const assistantMsg: ChatMessage = {
    id: streamedMsgAdded ? streamedMsgId : uid('msg'),
    conversationId,
    role: 'assistant',
    content,
    presentation,
    toolRuns: steps,
    createdAt: streamedMsgAdded ? streamedCreatedAt : new Date().toISOString(),
    ...(streamedMsgAdded ? { updatedAt: new Date().toISOString() } : {}),
  };

  saveMessage(assistantMsg);
  sseBroker.emit(`conv:${conversationId}`, streamedMsgAdded ? 'message_updated' : 'message_added', assistantMsg);
  bumpCredits(billing);
  runTurnMemoryHook(assistantMsg.content);
  return assistantMsg;
}

function bumpCredits(billing: ReturnType<typeof getBilling>) {
  const nextUsed = Math.min(billing.totalCredits, billing.usedCredits + 4);
  const nextPct = Math.min(100, Math.round((nextUsed / billing.totalCredits) * 100));
  updateBilling({ usedCredits: nextUsed, usagePercent: nextPct });
  sseBroker.broadcastUserEvent('billing_updated');
}

async function simulateLiveCallProgress(conversationId: string, msgId: string, callee: string, goal: string) {
  await delay(1400);
  const patchTranscript = (
    phase: 'connected' | 'completed',
    transcript: NonNullable<MessagePresentation['callPlan']>['transcript'],
    summary?: string
  ) => {
    const msgs = getMessages(conversationId);
    const existing = msgs.find((m) => m.id === msgId);
    if (!existing || !existing.presentation?.callPlan) return;
    if (existing.presentation.callPlan.phase === 'ended') return;
    const updated: ChatMessage = {
      ...existing,
      updatedAt: new Date().toISOString(),
      presentation: {
        ...existing.presentation,
        callPlan: {
          ...existing.presentation.callPlan,
          phase,
          transcript,
          durationMs: phase === 'completed' ? 24000 : undefined,
          hasRecording: phase === 'completed',
          summary,
        },
      },
    };
    saveMessage(updated);
    sseBroker.emit(`conv:${conversationId}`, 'message_updated', updated);
  };

  const lines: NonNullable<MessagePresentation['callPlan']>['transcript'] = [
    { id: 'cl-1', speaker: 'callee', text: `Hello, thank you for calling ${callee}, how can I help today?`, final: true, atMs: 1400 },
  ];
  patchTranscript('connected', [...lines]);

  await delay(1400);
  lines.push({
    id: 'cl-2',
    speaker: 'lark',
    text: `Hi there! I'm calling on behalf of Vishu regarding: ${goal}. Do you have availability today?`,
    final: true,
    atMs: 3200,
  });
  patchTranscript('connected', [...lines]);

  await delay(1500);
  lines.push({
    id: 'cl-3',
    speaker: 'callee',
    text: `Yes, absolutely — we've reserved the 7:00 PM slot under Vishu and will text confirmation shortly.`,
    final: true,
    atMs: 6500,
  });
  patchTranscript('connected', [...lines]);

  await delay(1200);
  lines.push({
    id: 'cl-4',
    speaker: 'lark',
    text: `Perfect, appreciate your help! Have a great evening.`,
    final: true,
    atMs: 9200,
  });
  patchTranscript(
    'completed',
    [...lines],
    `Confirmed booking with ${callee} for Vishu at 7:00 PM.`
  );
}

function buildInteractivePageHtml(title: string, prompt: string, authorName: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title.replace(/</g, '&lt;')}</title>
<style>
  body { margin: 0; font-family: Inter, -apple-system, sans-serif; background: linear-gradient(155deg, #1b2434 0%, #0d1018 100%); color: #f5f5f7; padding: 64px 24px; line-height: 1.65; }
  main { max-width: 760px; margin: 0 auto; }
  .badge { display: inline-block; padding: 5px 12px; border-radius: 999px; background: rgba(255,255,255,.08); border: 1px solid rgba(255,255,255,.15); font-size: 12px; letter-spacing: .04em; text-transform: uppercase; }
  h1 { font-size: clamp(32px, 5vw, 52px); letter-spacing: -0.03em; margin: 16px 0; font-weight: 500; }
  .card { margin-top: 28px; padding: 24px; border-radius: 20px; background: rgba(255,255,255,.06); border: 1px solid rgba(255,255,255,.12); backdrop-filter: blur(16px); }
</style>
</head>
<body>
  <main>
    <span class="badge">Page built by Lark</span>
    <h1>${title.replace(/</g, '&lt;')}</h1>
    <p>Curated by ${authorName.replace(/</g, '&lt;')} · Interactive live page generated from: "${prompt.replace(/</g, '&lt;')}".</p>
    <div class="card">
      <h2>Highlights</h2>
      <p>Edit this Page seamlessly by chatting in the paired Lark Project thread, share its public URL, or export as PDF.</p>
    </div>
  </main>
</body>
</html>`;
}

async function callExternalProvider(opts: {
  provider: 'openai' | 'anthropic' | 'gemini';
  model: string;
  apiKey: string;
  soulPrompt: string;
  history: ChatMessage[];
  memories: string[];
  memoryContext?: string;
  userText: string;
}): Promise<{ content: string; presentation?: MessagePresentation } | null> {
  const systemPrompt = `${opts.soulPrompt}

Known user memories:
${opts.memories.map((m) => `- ${m}`).join('\n') || '- None'}${opts.memoryContext || ''}

You can optionally return JSON when a structured card is best, or normal markdown prose.
If returning a structured card, wrap strictly as \`\`\`lark-card\n{ "content": "...", "presentation": { "kind": "..." } }\n\`\`\`.`;

  if (opts.provider === 'openai') {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model || 'gpt-4o-mini',
        messages: [
          { role: 'system', content: systemPrompt },
          ...opts.history.slice(-8).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
          { role: 'user', content: opts.userText },
        ],
      }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return parseMaybeCardResponse(j.choices?.[0]?.message?.content || '');
  }

  if (opts.provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': opts.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: opts.model || 'claude-3-7-sonnet-latest',
        max_tokens: 1400,
        system: systemPrompt,
        messages: [
          ...opts.history.slice(-8).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
          { role: 'user', content: opts.userText },
        ],
      }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const text = j.content?.find((b: { type: string }) => b.type === 'text')?.text || '';
    return parseMaybeCardResponse(text);
  }

  if (opts.provider === 'gemini') {
    const modelId = opts.model || 'gemini-2.5-flash';
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${encodeURIComponent(opts.apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: opts.userText }] }],
      }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    const text = j.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return parseMaybeCardResponse(text);
  }
  return null;
}

function parseMarkdownTableToPresentation(raw: string): { content: string; presentation?: MessagePresentation } | null {
  const tableMatch = raw.match(/(?:^|\n)((?:#{1,4}\s+([^\n]+)\n+)?\|[^\n]+\|\n\|[\s:|-]+\|\n(?:\|[^\n]+\|\n?)+)/);
  if (!tableMatch || tableMatch.index === undefined) return null;
  const fullBlock = tableMatch[1];
  const headingTitle = tableMatch[2]?.trim();
  const pipeLines = fullBlock
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('|') && l.endsWith('|'));
  if (pipeLines.length < 3) return null;

  const splitCells = (line: string) =>
    line
      .slice(1, -1)
      .split('|')
      .map((c) => c.trim());

  const headerCells = splitCells(pipeLines[0]);
  const alignCells = splitCells(pipeLines[1]);
  if (headerCells.length < 2 || !alignCells.every((c) => /^:?-+:?$/.test(c))) return null;

  const columns = headerCells.map((label, idx) => ({
    key: label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || `col_${idx}`,
    label,
    align: (/:$/.test(alignCells[idx] || '') && !/^:/.test(alignCells[idx] || '') ? 'right' : 'left') as 'left' | 'right',
  }));

  const rows = pipeLines.slice(2).map((line) => {
    const cells = splitCells(line);
    const rowObj: Record<string, string> = {};
    columns.forEach((col, idx) => {
      rowObj[col.key] = cells[idx] ?? '';
    });
    return rowObj;
  });

  if (rows.length === 0) return null;
  const blockStart = raw.indexOf(fullBlock);
  const beforeProse = blockStart > 0 ? raw.slice(0, blockStart).replace(/\n{3,}/g, '\n\n').trim() : '';
  const afterProse = blockStart >= 0 ? raw.slice(blockStart + fullBlock.length).replace(/\n{3,}/g, '\n\n').trim() : '';

  return {
    content: afterProse || beforeProse,
    presentation: {
      kind: 'table',
      ...(beforeProse && afterProse ? { intro: beforeProse } : {}),
      table: {
        title: headingTitle || 'Comparison',
        columns,
        rows,
      },
    },
  };
}

function normalizePresentationPayload(
  rawPres: Record<string, unknown>,
  innerContent: string,
  outsideText: string
): { content: string; presentation?: MessagePresentation } {
  const pres = { ...rawPres } as Record<string, unknown>;
  const rawKind = String(pres.kind || pres.type || '').trim().toLowerCase();
  const kindAlias: Record<string, MessagePresentation['kind']> = {
    comparison: 'table',
    table: 'table',
    document: 'summary',
    brief: 'summary',
    report: 'summary',
    note: 'summary',
    summary: 'summary',
    kpi: 'metrics',
    metrics: 'metrics',
    timeline: 'timeline',
    roadmap: 'timeline',
    chart: 'chart',
    checklist: 'checklist',
    action_items: 'action_items',
    code: 'code',
    choices: 'choices',
    calendar: 'calendar',
    flight_list: 'flight_list',
    product_grid: 'product_grid',
    product_list: 'product_list',
    order_summary: 'order_summary',
    call_plan: 'call_plan',
    text_template: 'text_template',
    links: 'links',
    images: 'images',
    website_hero: 'website_hero',
    text: 'text',
  };
  const kind = kindAlias[rawKind] || (pres.table ? 'table' : pres.markdown ? 'summary' : pres.source ? 'code' : undefined);
  if (!kind) {
    return { content: [innerContent, outsideText].filter(Boolean).join('\n\n').trim() };
  }
  pres.kind = kind;

  if (kind === 'table' && !pres.table) {
    const mdCandidate = parseMarkdownTableToPresentation(
      [typeof pres.markdown === 'string' ? pres.markdown : '', innerContent, outsideText].filter(Boolean).join('\n\n')
    );
    if (mdCandidate?.presentation?.table) {
      pres.table = {
        ...mdCandidate.presentation.table,
        ...(typeof pres.title === 'string' && pres.title.trim() ? { title: pres.title.trim() } : {}),
      };
      const cleanComment = outsideText && !outsideText.includes('|---') ? outsideText : mdCandidate.content;
      return { content: cleanComment.trim(), presentation: pres as unknown as MessagePresentation };
    }
  }

  if ((kind === 'summary' || kind === 'document') && !pres.markdown) {
    const bodyText = innerContent || (typeof pres.body === 'string' ? pres.body : '');
    if (bodyText.trim()) {
      pres.markdown = bodyText.trim();
      return { content: outsideText.trim(), presentation: pres as unknown as MessagePresentation };
    }
  }

  if (kind === 'code' && !pres.source && innerContent.trim()) {
    pres.source = innerContent.trim();
    return { content: outsideText.trim(), presentation: pres as unknown as MessagePresentation };
  }

  const combined =
    innerContent && outsideText && innerContent !== outsideText
      ? `${innerContent}\n\n${outsideText}`
      : innerContent || outsideText;

  return {
    content: combined.trim(),
    presentation: pres as unknown as MessagePresentation,
  };
}

export function parseMaybeCardResponse(raw: string): { content: string; presentation?: MessagePresentation } {
  const m = raw.match(/```(?:lark-card|json)\s*\n([\s\S]*?)\n```/);
  if (m) {
    try {
      const parsed = JSON.parse(m[1]) as {
        content?: string;
        presentation?: Record<string, unknown>;
        kind?: string;
        type?: string;
      };
      const outside = raw.replace(m[0], '').trim();
      const rawPres = parsed?.presentation || (parsed?.kind || parsed?.type ? (parsed as Record<string, unknown>) : null);
      if (rawPres && typeof rawPres === 'object') {
        const norm = normalizePresentationPayload(rawPres, String(parsed.content || '').trim(), outside);
        if (norm.presentation) return norm;
      }
    } catch {
      // fall through
    }
  }
  const mdTable = parseMarkdownTableToPresentation(raw);
  if (mdTable) return mdTable;
  return { content: raw.trim() };
}

async function callAntigravityCli(opts: {
  model: string;
  soulPrompt: string;
  history: ChatMessage[];
  memories: string[];
  memoryContext?: string;
  userText: string;
}): Promise<{ content: string; presentation?: MessagePresentation } | null> {
  const recentHistory = opts.history
    .map((m) => `${m.role === 'assistant' ? 'Lark' : 'User'}: ${m.content}`)
    .join('\n');
  const prompt = `${opts.soulPrompt}

Known user memories:
${opts.memories.map((m) => `- ${m}`).join('\n') || '- None'}${opts.memoryContext || ''}

Recent context:
${recentHistory}

Respond concisely to the user's message. If a structured visual card helps (code, table, summary), you may optionally include a \`\`\`lark-card JSON block, or simply respond in clear Markdown.
User: ${opts.userText}`;

  const modelFlag = opts.model && opts.model.startsWith('gemini') ? opts.model : 'gemini-4-hydrogen-low';
  const agyArgs = [
    '--settings={"modelProvider":null}',
    '--output-format=text',
    '--disable-slash-commands',
    ...(/-(?:none|low|medium|high|xhigh|max)$/i.test(modelFlag) ? [] : ['--effort=medium']),
    `--model=${modelFlag}`,
    `-p=${prompt}`,
  ];
  const { stdout } = await execFileAsync(
    'agy',
    agyArgs,
    { timeout: 90000, maxBuffer: 2 * 1024 * 1024 }
  );
  const text = stdout.trim();
  if (!text) return null;
  return parseMaybeCardResponse(text);
}
