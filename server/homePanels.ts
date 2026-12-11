import type { HomeCard } from '../shared/types.ts';
import { deleteHomeCard, getHomeCards, saveHomeCard } from './db.ts';
import { sseBroker } from './sse.ts';
import { fetchHackerNewsTop, validateWidgetTsx } from './tools.ts';

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export interface HomePanelSummary {
  id: string;
  title: string;
  group: string;
  dismissible: boolean;
  widgetState?: Record<string, unknown>;
  fallbackText?: string;
  updatedAt: string;
}

export interface CreateHomePanelInput {
  title?: string;
  prompt?: string;
  goal?: number;
  unit?: string;
  quickButtons?: number[];
  items?: Array<{ id?: string; label: string; block?: string; done?: boolean }>;
  tsxBody?: string;
  widgetState?: Record<string, unknown>;
  icon?: 'drop' | 'spark' | 'flame' | 'github' | 'cart' | 'clock';
}

export interface UpdateHomePanelInput {
  panelId?: string;
  targetTitle?: string;
  newTitle?: string;
  goal?: number;
  unit?: string;
  quickButtons?: number[];
  addButtons?: number[];
  tsxBody?: string;
  widgetStatePatch?: Record<string, unknown>;
  addItems?: Array<{ label: string; block?: string }>;
  checkItem?: string;
  uncheckItem?: string;
  instructions?: string;
}

export function listHomePanels(): HomePanelSummary[] {
  return getHomeCards()
    .filter((c) => c.kind === 'widget' && c.presentation)
    .map((c) => ({
      id: c.id,
      title: c.presentation?.header?.title || c.presentation?.fallback?.title || 'Panel',
      group: c.placement?.group || 'panels',
      dismissible: Boolean(c.placement?.dismissible ?? true),
      widgetState: c.presentation?.widgetState,
      fallbackText: c.presentation?.fallback?.text,
      updatedAt: c.updatedAt,
    }));
}

export function findHomePanel(opts: { panelId?: string; targetTitle?: string; query?: string }): HomeCard | undefined {
  const widgets = getHomeCards().filter((c) => c.kind === 'widget' && c.presentation);
  if (opts.panelId) {
    const byId = widgets.find((c) => c.id === opts.panelId);
    if (byId) return byId;
  }

  const rawTarget = (opts.targetTitle || opts.query || '').trim().toLowerCase();
  if (!rawTarget) return widgets[0];

  const exact = widgets.find((c) => (c.presentation?.header?.title || '').trim().toLowerCase() === rawTarget);
  if (exact) return exact;

  const cleanNeedle = rawTarget
    .replace(/\b(the|my|home|panel|widget|sidebar|tracker|card|from|on|to)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleanNeedle) {
    const includes = widgets.find((c) => {
      const title = (c.presentation?.header?.title || '').toLowerCase();
      return title.includes(cleanNeedle) || cleanNeedle.includes(title);
    });
    if (includes) return includes;

    const tokens = cleanNeedle.split(/\s+/).filter((t) => t.length >= 3);
    if (tokens.length > 0) {
      let best: { card: HomeCard; score: number } | null = null;
      for (const card of widgets) {
        const hay = `${card.presentation?.header?.title || ''} ${card.presentation?.fallback?.text || ''}`.toLowerCase();
        const score = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0);
        if (score > 0 && (!best || score > best.score)) {
          best = { card, score };
        }
      }
      if (best) return best.card;
    }
  }

  if (/\b(water|hydration|drink)\b/i.test(rawTarget)) {
    return widgets.find((c) => c.presentation?.widgetState?.goalMl !== undefined);
  }
  if (/\b(checklist|ship\s*night|deep-?work|todo|tasks)\b/i.test(rawTarget)) {
    return widgets.find((c) => Array.isArray(c.presentation?.widgetState?.items));
  }
  return undefined;
}

function buildHydrationTsxBody(): string {
  return `(() => {
  const st = widgetState || {};
  const goalMl = Math.max(100, Number(st.goalMl || 2500));
  const totalMl = Math.max(0, Number(st.totalMl || 0));
  const unit = String(st.unit || 'ml');
  const entries = Array.isArray(st.entries) ? st.entries : [];
  const quickButtons = Array.isArray(st.quickButtons) && st.quickButtons.length > 0 ? st.quickButtons : [250, 500];
  const [customInput, setCustomInput] = React.useState('');
  const pct = Math.min(100, Math.round((totalMl / goalMl) * 100));
  const remaining = Math.max(0, goalMl - totalMl);
  const addMl = (ml) => {
    const clean = Math.max(1, Math.round(Number(ml) || 0));
    if (!clean) return;
    const nextTotal = totalMl + clean;
    const nextEntries = [...entries, { id: 'w-' + Date.now(), ml: clean, at: new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) }];
    setWidgetState({ ...st, totalMl: nextTotal, goalMl, unit, quickButtons, entries: nextEntries });
  };
  const undoLast = () => {
    if (entries.length === 0) return;
    const last = entries[entries.length - 1];
    setWidgetState({ ...st, totalMl: Math.max(0, totalMl - Number(last.ml || 0)), goalMl, unit, quickButtons, entries: entries.slice(0, -1) });
  };
  return (
    <View style={widgetStyle('body')}>
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6 }}>
          <Text style={widgetStyle('metric')}>{totalMl.toLocaleString()} {unit}</Text>
          <Text style={widgetStyle('entryMeta')}>/ {goalMl.toLocaleString()} {unit}</Text>
        </View>
        <Text style={widgetStyle('entryMeta')}>
          {remaining > 0 ? remaining.toLocaleString() + ' ' + unit + ' to go today' : 'Daily goal reached'}
        </Text>
        <View style={widgetStyle('progressTrack')}>
          <View style={{ ...widgetStyle('progressFill'), width: pct + '%' }} />
        </View>
      </View>

      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
        {quickButtons.map((amt) => (
          <Pressable key={amt} onPress={() => addMl(amt)} style={[widgetStyle('button'), { flex: 1, minWidth: 88, alignItems: 'center' }]}>
            <Text style={widgetStyle('buttonLabel')}>+{amt} {unit}</Text>
          </Pressable>
        ))}
        {entries.length > 0 && (
          <Pressable onPress={undoLast} style={[widgetStyle('button'), { alignItems: 'center' }]}>
            <Text style={widgetStyle('buttonLabel')}>Undo</Text>
          </Pressable>
        )}
      </View>

      <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
        <input
          type="number"
          value={customInput}
          onChange={(e) => setCustomInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && Number(customInput) > 0) {
              addMl(Number(customInput));
              setCustomInput('');
            }
          }}
          placeholder={'Other amount in ' + unit}
          style={{
            flex: 1,
            height: 32,
            borderRadius: 10,
            border: '1px solid var(--stroke-secondary)',
            background: 'var(--cell-bg)',
            color: 'var(--text-primary)',
            padding: '0 10px',
            fontSize: 12.5,
            outline: 'none',
          }}
        />
        {Number(customInput) > 0 && (
          <Pressable
            onPress={() => {
              addMl(Number(customInput));
              setCustomInput('');
            }}
            style={widgetStyle('button')}
          >
            <Text style={widgetStyle('buttonLabel')}>Add</Text>
          </Pressable>
        )}
      </View>

      <View style={widgetStyle('stackSm')}>
        {entries.length === 0 ? (
          <View style={[widgetStyle('entryRow'), { justifyContent: 'center', opacity: 0.72 }]}>
            <Text style={widgetStyle('entryMeta')}>No entries logged yet today.</Text>
          </View>
        ) : (
          entries.slice(-3).reverse().map((e) => (
            <View key={e.id} style={widgetStyle('entryRow')}>
              <Text style={widgetStyle('entryTitle')}>+{e.ml} {unit}</Text>
              <Text style={widgetStyle('entryMeta')}>{e.at}</Text>
            </View>
          ))
        )}
      </View>
    </View>
  );
})()`;
}

function buildChecklistTsxBody(): string {
  return `(() => {
  const st = widgetState || {};
  const items = Array.isArray(st.items) ? st.items : [];
  const checkedIds = Array.isArray(st.checkedIds) ? st.checkedIds : [];
  const collapsed = Array.isArray(st.collapsedBlocks) ? st.collapsedBlocks : [];
  const toggleItem = (id) => {
    const next = checkedIds.includes(id) ? checkedIds.filter((x) => x !== id) : [...checkedIds, id];
    setWidgetState({ ...st, items, checkedIds: next, collapsedBlocks: collapsed });
  };
  const toggleBlock = (blk) => {
    const next = collapsed.includes(blk) ? collapsed.filter((b) => b !== blk) : [...collapsed, blk];
    setWidgetState({ ...st, items, checkedIds, collapsedBlocks: next });
  };
  const pct = items.length ? Math.round((checkedIds.length / items.length) * 100) : 0;
  const blocks = Array.from(new Set(items.map((i) => i.block || 'Tasks')));
  return (
    <View style={widgetStyle('body')}>
      <View style={widgetStyle('rowBetween')}>
        <Text style={widgetStyle('entryTitle')}>{checkedIds.length} of {items.length} done</Text>
        <Text style={widgetStyle('factDelta')}>{pct}%</Text>
      </View>
      <View style={widgetStyle('progressTrack')}>
        <View style={{ ...widgetStyle('progressFill'), width: pct + '%' }} />
      </View>
      <View style={widgetStyle('stackSm')}>
        {blocks.map((blk) => {
          const isCollapsed = collapsed.includes(blk);
          const blkItems = items.filter((i) => (i.block || 'Tasks') === blk);
          const sorted = [...blkItems.filter((i) => !checkedIds.includes(i.id)), ...blkItems.filter((i) => checkedIds.includes(i.id))];
          return (
            <View key={blk} style={{ gap: 4 }}>
              <Pressable onPress={() => toggleBlock(blk)} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 }}>
                <Text style={widgetStyle('entryMeta')}>{blk}</Text>
                <Text style={widgetStyle('entryMeta')}>{isCollapsed ? '+' : '−'}</Text>
              </Pressable>
              {!isCollapsed && sorted.map((it) => {
                const done = checkedIds.includes(it.id);
                return (
                  <Pressable key={it.id} onPress={() => toggleItem(it.id)} style={widgetStyle('entryRow')}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
                      <View style={[widgetStyle('sourceDot'), widgetStyle(done ? 'sourceDotTeal' : 'sourceDotQuiet')]} />
                      <Text style={[widgetStyle('entryTitle'), done ? { opacity: 0.45, textDecorationLine: 'line-through' } : null]}>{it.label}</Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          );
        })}
      </View>
    </View>
  );
})()`;
}

function inferPanelTitle(prompt: string, fallbackDefault: string): string {
  const quoted = prompt.match(/["“']([^"”']{2,40})["”']/);
  if (quoted?.[1]) return quoted[1].trim();

  const named = prompt.match(
    /\b(?:called|named|titled)\s+([A-Za-z0-9][A-Za-z0-9\s\-_]{1,34}?)(?=\s+(?:to|with|on|for|panel|widget|tracker)\b|$)/i
  );
  if (named?.[1]) return named[1].trim();

  const trackerMatch = prompt.match(
    /\b(?:add|create|make|build|pin)\s+(?:a\s+|an\s+)?(?:simple\s+|quick\s+|new\s+|custom\s+|daily\s+)?([A-Za-z0-9][A-Za-z0-9\s\-]{1,32}?)\s+(?:tracker\s+)?(?:panel|widget)\b/i
  );
  if (trackerMatch?.[1]) {
    const cleaned = trackerMatch[1]
      .replace(/^(home|simple|new|quick|custom|my)\s+/i, '')
      .trim();
    if (cleaned && cleaned.toLowerCase() !== 'home') {
      return cleaned
        .split(/\s+/)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
    }
  }

  return fallbackDefault;
}

function parseNumericGoal(text: string): { goal?: number; unit?: string } {
  const goalMatch = text.match(
    /\b(?:goal|target)\s+(?:of|is|to|=|at)?\s*(\d[\d,]*)\s*(ml|l|oz|liters?|steps?|mins?|minutes?|pages?|tasks?|kcal|cal)?\b/i
  );
  if (goalMatch) {
    const num = Number(goalMatch[1].replace(/,/g, ''));
    if (Number.isFinite(num) && num > 0) {
      return { goal: num, ...(goalMatch[2] ? { unit: goalMatch[2].toLowerCase() } : {}) };
    }
  }
  const mlMatch = text.match(/(?<!\+)\b(\d[\d,]*)\s*(ml|l|oz|liters?|steps?|mins?|minutes?|pages?|tasks?|kcal|cal)\b/i);
  if (mlMatch) {
    const num = Number(mlMatch[1].replace(/,/g, ''));
    if (Number.isFinite(num) && num > 0) {
      return { goal: num, unit: mlMatch[2].toLowerCase() };
    }
  }
  return {};
}

function parseQuickButtons(text: string): number[] {
  const nums = Array.from(text.matchAll(/\+(\d{2,4})\s*(?:ml)?/gi))
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n) && n > 0);
  return Array.from(new Set(nums));
}

export async function buildHomePanelCard(input: CreateHomePanelInput): Promise<HomeCard> {
  const prompt = (input.prompt || input.title || 'Custom Pulse').trim();
  const lower = prompt.toLowerCase();
  const now = new Date().toISOString();
  const order = 10 + getHomeCards().filter((c) => c.kind === 'widget').length;

  // Custom TSX supplied explicitly by LLM/tool
  if (input.tsxBody && input.tsxBody.trim()) {
    const check = validateWidgetTsx(input.tsxBody);
    if (!check.ok) {
      throw new Error(`Widget TSX compile failed: ${check.error}`);
    }
    const cleanTitle = (input.title || inferPanelTitle(prompt, 'Custom Panel')).slice(0, 48);
    return {
      id: uid('hc-widget'),
      kind: 'widget',
      placement: { order, group: 'panels', dismissible: true },
      presentation: {
        requiredRuntimeVersion: '3.1.0',
        app: true,
        openAtStart: true,
        widgetState: input.widgetState || {},
        body: input.tsxBody.trim(),
        header: {
          title: cleanTitle,
          attributions: [{ symbol: input.icon || 'spark' }],
        },
        actions: [{ id: 'custom-ask', label: 'Ask in Chat', placement: 'footer', prompt: `Update my ${cleanTitle} panel` }],
        fallback: { title: cleanTitle, text: `${cleanTitle} live panel` },
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  // Hydration / Water panel
  if (/\b(water|hydration|drink)\b/i.test(`${lower} ${(input.title || '').toLowerCase()}`)) {
    const parsedGoal = parseNumericGoal(prompt);
    const goalMl = Number(input.goal || parsedGoal.goal || 2500);
    const unit = input.unit || parsedGoal.unit || 'ml';
    const parsedBtns = parseQuickButtons(prompt);
    const quickButtons =
      input.quickButtons && input.quickButtons.length > 0
        ? input.quickButtons
        : parsedBtns.length > 0
          ? Array.from(new Set([...parsedBtns, 250, 500])).slice(0, 3).sort((a, b) => a - b)
          : [250, 500];
    const cleanTitle = input.title?.trim() || inferPanelTitle(prompt, 'Water');
    const body = buildHydrationTsxBody();
    return {
      id: uid('hc-widget'),
      kind: 'widget',
      placement: { order, group: 'panels', dismissible: true },
      presentation: {
        requiredRuntimeVersion: '3.1.0',
        app: true,
        openAtStart: true,
        widgetState: {
          totalMl: 0,
          goalMl,
          unit,
          quickButtons,
          entries: [],
          ...(input.widgetState || {}),
        },
        body,
        header: { title: cleanTitle, attributions: [{ symbol: input.icon || 'spark' }] },
        actions: [{ id: 'water-summary', label: 'Summarize today', placement: 'footer', prompt: `Summarize my ${cleanTitle} intake today` }],
        fallback: { title: cleanTitle, text: `0 / ${goalMl.toLocaleString()} ${unit} logged today` },
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  // Checklist / Deep-Work / Ship Night / Routine
  if (input.items?.length || /\b(deep-?work|ship\s*night|lotus|schedule|checklist|routine|tasks?|todo)\b/i.test(lower)) {
    const cleanTitle = input.title?.trim() || inferPanelTitle(prompt, /lotus/i.test(lower) ? 'Lotus Ship Night' : 'Daily Checklist');
    const initialItems =
      input.items && input.items.length > 0
        ? input.items.map((it, idx) => ({
            id: it.id || `c-${idx + 1}`,
            block: it.block || 'Tasks',
            label: it.label,
          }))
        : [
            { id: 'c1', block: 'Morning', label: 'Review priorities & blockers' },
            { id: 'c2', block: 'Core Sprint', label: 'Ship primary milestone' },
            { id: 'c3', block: 'Core Sprint', label: 'Run tests & verify edge cases' },
            { id: 'c4', block: 'Wrap-up', label: 'Clean commit & changelog' },
          ];
    const body = buildChecklistTsxBody();
    return {
      id: uid('hc-widget'),
      kind: 'widget',
      placement: { order, group: 'panels', dismissible: true },
      presentation: {
        requiredRuntimeVersion: '3.1.0',
        app: true,
        openAtStart: true,
        widgetState: { items: initialItems, checkedIds: [], collapsedBlocks: [], ...(input.widgetState || {}) },
        body,
        header: { title: cleanTitle, attributions: [{ symbol: input.icon || 'spark' }] },
        actions: [{ id: 'dw-ask', label: 'Update in Chat', placement: 'footer', prompt: `Review my ${cleanTitle} progress` }],
        fallback: { title: cleanTitle, text: `0 of ${initialItems.length} done` },
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  // GitHub repo pulse
  if (/github|repos?|ci build/i.test(lower)) {
    const cleanTitle = input.title?.trim() || 'GitHub Pulse';
    const body = `(() => {
  const [filter, setFilter] = React.useState('all');
  const repos = [
    { name: 'Anvaya-SH/Padma', status: 'failing', prs: 2, note: 'npm audit · Nix CI', color: 'sourceDotOrange' },
    { name: 'Anvaya-SH/Lark-Core', status: 'passing', prs: 1, note: 'all checks green', color: 'sourceDotTeal' },
    { name: 'Anvaya-SH/SkyShader', status: 'passing', prs: 0, note: 'Ambient LUT v3.1', color: 'sourceDotBlue' }
  ];
  const visible = filter === 'all' ? repos : repos.filter(r => r.status === filter);
  return (
    <View style={widgetStyle('body')}>
      <View style={[widgetStyle('rowBetween'), { alignItems: 'center' }]}>
        <Pressable onPress={() => setFilter(filter === 'all' ? 'failing' : 'all')} style={widgetStyle('button')}>
          <Text style={widgetStyle('buttonLabel')}>{filter === 'all' ? 'All repos (3)' : 'Needs attention (1)'}</Text>
        </Pressable>
        <Text style={[widgetStyle('entryMeta'), widgetStyle('factDelta')]}>3 open PRs</Text>
      </View>
      <View style={widgetStyle('stackSm')}>
        {visible.map((r) => (
          <Pressable
            key={r.name}
            onPress={() => onAction('prompt', { prompt: 'Check CI status and PRs for ' + r.name })}
            style={widgetStyle('entryRow')}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
              <View style={[widgetStyle('sourceDot'), widgetStyle(r.color)]} />
              <View style={{ flex: 1 }}>
                <Text style={widgetStyle('entryTitle')}>{r.name}</Text>
                <Text style={widgetStyle('entryMeta')}>{r.note}</Text>
              </View>
            </View>
            <Text style={widgetStyle('entryTrailingSecondary')}>{r.prs > 0 ? r.prs + ' PR' : 'Clean'}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
})()`;
    return {
      id: uid('hc-widget'),
      kind: 'widget',
      placement: { order, group: 'panels', dismissible: true },
      presentation: {
        requiredRuntimeVersion: '3.1.0',
        app: true,
        body,
        header: { title: cleanTitle, attributions: [{ brand: 'GitHub' }] },
        actions: [{ id: 'gh-ask', label: 'Ask about CI', placement: 'footer', prompt: 'Summarize failing CI checks and open PRs' }],
        fallback: { title: cleanTitle, text: 'Live repo status' },
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  // Hacker News Live
  if (/hacker\s*news|hn|stories|tech news/i.test(lower)) {
    const cleanTitle = input.title?.trim() || 'Hacker News Live';
    const stories = (await fetchHackerNewsTop(3)).map((s) => ({
      title: s.title.slice(0, 44) + (s.title.length > 44 ? '…' : ''),
      meta: `${s.score} pts · ${s.comments}c`,
      url: s.url,
    }));
    const body = `(() => {
  const items = ${JSON.stringify(stories)};
  return (
    <View style={widgetStyle('body')}>
      <View style={widgetStyle('stackSm')}>
        {items.map((item, idx) => (
          <Pressable
            key={idx}
            onPress={() => onAction('prompt', { prompt: 'Summarize Hacker News discussion for: ' + item.title })}
            style={widgetStyle('entryRow')}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1 }}>
              <View style={[widgetStyle('sourceDot'), widgetStyle('sourceDotOrange')]} />
              <View style={{ flex: 1 }}>
                <Text style={widgetStyle('entryTitle')}>{item.title}</Text>
                <Text style={widgetStyle('entryMeta')}>{item.meta}</Text>
              </View>
            </View>
          </Pressable>
        ))}
      </View>
    </View>
  );
})()`;
    return {
      id: uid('hc-widget'),
      kind: 'widget',
      placement: { order, group: 'panels', dismissible: true },
      presentation: {
        requiredRuntimeVersion: '3.1.0',
        app: true,
        body,
        header: { title: cleanTitle, attributions: [{ symbol: 'flame' }] },
        actions: [{ id: 'hn-more', label: 'Full digest', placement: 'footer', prompt: 'Show me Hacker News top stories' }],
        fallback: { title: cleanTitle, text: 'Live top tech stories' },
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  // Habit / Streak daily 3-dot tracker
  if (/\b(habit|streak)\b/i.test(lower)) {
    const cleanTitle =
      input.title?.trim() ||
      prompt
        .replace(/^(create|build|make|add)\s+(a\s+)?(home\s+)?(panel|widget)\s*:?\s*(for|to|about|tracking)?\s*/i, '')
        .replace(/^[:\s-]+/, '')
        .slice(0, 32) ||
      'Daily Habit';
    const prettyTitle = cleanTitle.charAt(0).toUpperCase() + cleanTitle.slice(1);
    const body = `(() => {
  const st = widgetState || {};
  const done = Array.isArray(st.done) ? st.done : [true, false, false];
  const labels = Array.isArray(st.labels) ? st.labels : ['Morning check-in', 'Focused deep sprint', 'Evening review'];
  const completed = done.filter(Boolean).length;
  const toggleIdx = (idx) => {
    const next = done.map((v, i) => (i === idx ? !v : v));
    setWidgetState({ ...st, done: next, labels });
  };
  return (
    <View style={widgetStyle('body')}>
      <View style={[widgetStyle('factsRow'), { justifyContent: 'space-between', alignItems: 'center' }]}>
        <View>
          <Text style={widgetStyle('metric')}>{completed}/{labels.length}</Text>
          <Text style={widgetStyle('entryMeta')}>Completed today</Text>
        </View>
        <View style={{ flexDirection: 'row', gap: 5 }}>
          {[1,1,1,1,0,1,1].map((ok, i) => (
            <View key={i} style={[widgetStyle('streakDot'), ok ? widgetStyle('streakDotFilled') : null]} />
          ))}
        </View>
      </View>
      <View style={widgetStyle('stackSm')}>
        {labels.map((lbl, idx) => (
          <Pressable
            key={lbl}
            onPress={() => toggleIdx(idx)}
            style={widgetStyle('entryRow')}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, flex: 1 }}>
              <View style={[widgetStyle('sourceDot'), widgetStyle(done[idx] ? 'sourceDotTeal' : 'sourceDotQuiet')]} />
              <Text style={widgetStyle('entryTitle')}>{lbl}</Text>
            </View>
            <Text style={[widgetStyle('entryMeta'), widgetStyle('factDelta')]}>{done[idx] ? 'Done' : 'Tap'}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
})()`;
    return {
      id: uid('hc-widget'),
      kind: 'widget',
      placement: { order, group: 'panels', dismissible: true },
      presentation: {
        requiredRuntimeVersion: '3.1.0',
        app: true,
        openAtStart: true,
        widgetState: { done: [true, false, false], labels: ['Morning check-in', 'Focused deep sprint', 'Evening review'], ...(input.widgetState || {}) },
        body,
        header: { title: prettyTitle, attributions: [{ symbol: input.icon || 'spark' }] },
        actions: [{ id: 'habit-ask', label: 'Ask in Chat', placement: 'footer', prompt: `Update my ${prettyTitle} panel` }],
        fallback: { title: prettyTitle, text: `${prettyTitle} live panel` },
      },
      createdAt: now,
      updatedAt: now,
    };
  }

  // Generic parameterized counter / goal / tracker panel with widgetState support
  const parsedGoal = parseNumericGoal(prompt);
  const cleanTitle =
    input.title?.trim() ||
    inferPanelTitle(
      prompt,
      prompt
        .replace(/^(create|build|make|add)\s+(a\s+)?(home\s+)?(panel|widget)\s*:?\s*(for|to|about|tracking)?\s*/i, '')
        .replace(/^[:\s-]+/, '')
        .slice(0, 30) || 'Custom Pulse'
    );
  const goal = Number(input.goal || parsedGoal.goal || 5);
  const unit = input.unit || parsedGoal.unit || 'done';
  const body = `(() => {
  const st = widgetState || {};
  const count = Math.max(0, Number(st.count || 0));
  const goal = Math.max(1, Number(st.goal || ${goal}));
  const unit = String(st.unit || ${JSON.stringify(unit)});
  const notes = Array.isArray(st.notes) ? st.notes : [];
  const pct = Math.min(100, Math.round((count / goal) * 100));
  const [draft, setDraft] = React.useState('');
  const step = (delta) => {
    setWidgetState({ ...st, count: Math.max(0, count + delta), goal, unit, notes });
  };
  const addNote = () => {
    const clean = draft.trim();
    if (!clean) return;
    setWidgetState({ ...st, count: count + 1, goal, unit, notes: [{ id: 'n-' + Date.now(), text: clean }, ...notes].slice(0, 6) });
    setDraft('');
  };
  return (
    <View style={widgetStyle('body')}>
      <View style={widgetStyle('rowBetween')}>
        <View>
          <Text style={widgetStyle('metric')}>{count} / {goal}</Text>
          <Text style={widgetStyle('entryMeta')}>{unit} · {pct}% complete</Text>
        </View>
        <View style={{ flexDirection: 'row', gap: 6 }}>
          <Pressable onPress={() => step(-1)} style={widgetStyle('button')}>
            <Text style={widgetStyle('buttonLabel')}>−1</Text>
          </Pressable>
          <Pressable onPress={() => step(1)} style={widgetStyle('button')}>
            <Text style={widgetStyle('buttonLabel')}>+1</Text>
          </Pressable>
        </View>
      </View>
      <View style={widgetStyle('progressTrack')}>
        <View style={{ ...widgetStyle('progressFill'), width: pct + '%' }} />
      </View>
      <View style={{ flexDirection: 'row', gap: 6 }}>
        <input
          type="text"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') addNote(); }}
          placeholder="Log entry..."
          style={{
            flex: 1,
            height: 30,
            borderRadius: 10,
            border: '1px solid var(--stroke-secondary)',
            background: 'var(--cell-bg)',
            color: 'var(--text-primary)',
            padding: '0 10px',
            fontSize: 12,
            outline: 'none',
          }}
        />
        <Pressable onPress={addNote} style={widgetStyle('button')}>
          <Text style={widgetStyle('buttonLabel')}>Log</Text>
        </Pressable>
      </View>
      {notes.length > 0 && (
        <View style={widgetStyle('stackSm')}>
          {notes.slice(0, 3).map((n) => (
            <View key={n.id} style={widgetStyle('entryRow')}>
              <Text style={widgetStyle('entryTitle')}>{n.text}</Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
})()`;

  return {
    id: uid('hc-widget'),
    kind: 'widget',
    placement: { order, group: 'panels', dismissible: true },
    presentation: {
      requiredRuntimeVersion: '3.1.0',
      app: true,
      openAtStart: true,
      widgetState: { count: 0, goal, unit, notes: [], ...(input.widgetState || {}) },
      body,
      header: { title: cleanTitle, attributions: [{ symbol: input.icon || 'spark' }] },
      actions: [{ id: 'custom-ask', label: 'Ask in Chat', placement: 'footer', prompt: `Update my ${cleanTitle} panel` }],
      fallback: { title: cleanTitle, text: `${cleanTitle} live panel` },
    },
    createdAt: now,
    updatedAt: now,
  };
}

export async function createHomePanelLive(input: CreateHomePanelInput): Promise<{ card: HomeCard; tempId: string }> {
  const tempId = uid('skel');
  const previewTitle = (input.title || input.prompt || 'New panel').slice(0, 44);
  sseBroker.broadcastUserEvent('home_panel_building', { tempId, title: previewTitle });
  const card = await buildHomePanelCard(input);
  const check = validateWidgetTsx(card.presentation!.body);
  if (!check.ok) {
    throw new Error(`Widget compile failed: ${check.error}`);
  }
  saveHomeCard(card);
  sseBroker.broadcastUserEvent('home_panel_updated', { card, tempId });
  sseBroker.broadcastUserEvent('home_cards_updated', { cardId: card.id });
  return { card, tempId };
}

export function updateHomePanelLive(input: UpdateHomePanelInput): {
  ok: boolean;
  card?: HomeCard;
  changes: string[];
  error?: string;
} {
  const card = findHomePanel({ panelId: input.panelId, targetTitle: input.targetTitle, query: input.instructions });
  if (!card || !card.presentation) {
    return {
      ok: false,
      changes: [],
      error: `No matching Home panel found for "${input.targetTitle || input.panelId || 'request'}".`,
    };
  }

  const prevPres = card.presentation;
  const prevState = { ...(prevPres.widgetState || {}) } as Record<string, unknown>;
  const instr = (input.instructions || '').trim();
  const changes: string[] = [];

  // 1. Optional TSX upgrade
  let nextBody = prevPres.body;
  if (input.tsxBody && input.tsxBody.trim()) {
    const check = validateWidgetTsx(input.tsxBody);
    if (!check.ok) {
      return { ok: false, changes: [], error: `Updated widget TSX failed validation: ${check.error}` };
    }
    nextBody = input.tsxBody.trim();
    changes.push('updated panel layout');
  }

  // 2. Rename title
  const nextTitle = (input.newTitle || '').trim() || prevPres.header?.title || 'Panel';
  if (input.newTitle && input.newTitle.trim() && input.newTitle.trim() !== prevPres.header?.title) {
    changes.push(`renamed to "${input.newTitle.trim()}"`);
  }

  // 3. Parse numeric goals / buttons from instructions if explicit fields weren't passed
  const instrGoal = parseNumericGoal(instr).goal;
  const effectiveGoal = input.goal ?? instrGoal;
  if (effectiveGoal !== undefined) {
    if ('goalMl' in prevState || /\bml\b/i.test(instr) || /hydration|water/i.test(nextTitle)) {
      prevState.goalMl = effectiveGoal;
      // Upgrade legacy hardcoded Water TSX to dynamic hydration TSX if it doesn't inspect quickButtons yet
      if (!nextBody.includes('st.quickButtons') && !input.tsxBody) {
        nextBody = buildHydrationTsxBody();
      }
      changes.push(`goal set to ${effectiveGoal.toLocaleString()} ${String(prevState.unit || input.unit || 'ml')}`);
    } else {
      prevState.goal = effectiveGoal;
      changes.push(`goal set to ${effectiveGoal}`);
    }
  }

  if (input.unit) {
    prevState.unit = input.unit;
    changes.push(`unit set to ${input.unit}`);
  }

  // 4. Quick-action buttons (e.g. +250ml, +500ml)
  const instrButtons = parseQuickButtons(instr);
  const existingBtns = Array.isArray(prevState.quickButtons)
    ? (prevState.quickButtons as number[]).map(Number).filter((n) => n > 0)
    : [250];
  let mergedButtons: number[] | null = null;
  if (input.quickButtons && input.quickButtons.length > 0) {
    mergedButtons = Array.from(new Set(input.quickButtons.map(Number).filter((n) => n > 0))).sort((a, b) => a - b);
  } else if ((input.addButtons && input.addButtons.length > 0) || instrButtons.length > 0) {
    mergedButtons = Array.from(new Set([...existingBtns, ...(input.addButtons || []), ...instrButtons])).sort((a, b) => a - b);
  }
  if (mergedButtons) {
    prevState.quickButtons = mergedButtons;
    if (!nextBody.includes('st.quickButtons') && !input.tsxBody && ('goalMl' in prevState || /hydration|water/i.test(nextTitle))) {
      nextBody = buildHydrationTsxBody();
    }
    changes.push(`quick buttons: ${mergedButtons.map((b) => `+${b} ${String(prevState.unit || 'ml')}`).join(', ')}`);
  }

  // 5. Checklist mutations
  if (Array.isArray(prevState.items)) {
    const items = [...(prevState.items as Array<{ id: string; label: string; block?: string }>)];
    const checkedIds = Array.isArray(prevState.checkedIds) ? [...(prevState.checkedIds as string[])] : [];
    if (input.addItems && input.addItems.length > 0) {
      for (const it of input.addItems) {
        items.push({ id: uid('ci'), label: it.label, block: it.block || 'Tasks' });
      }
      prevState.items = items;
      changes.push(`added ${input.addItems.length} item(s)`);
    }
    if (input.checkItem) {
      const needle = input.checkItem.toLowerCase();
      const hit = items.find((i) => i.label.toLowerCase().includes(needle));
      if (hit && !checkedIds.includes(hit.id)) {
        checkedIds.push(hit.id);
        prevState.checkedIds = checkedIds;
        changes.push(`checked "${hit.label}"`);
      }
    }
    if (input.uncheckItem) {
      const needle = input.uncheckItem.toLowerCase();
      const hit = items.find((i) => i.label.toLowerCase().includes(needle));
      if (hit) {
        prevState.checkedIds = checkedIds.filter((id) => id !== hit.id);
        changes.push(`unchecked "${hit.label}"`);
      }
    }
  }

  // 6. Arbitrary state patch
  if (input.widgetStatePatch && typeof input.widgetStatePatch === 'object') {
    Object.assign(prevState, input.widgetStatePatch);
    if (changes.length === 0) changes.push('updated panel state');
  }

  const updatedCard: HomeCard = {
    ...card,
    presentation: {
      ...prevPres,
      body: nextBody,
      widgetState: prevState,
      header: {
        ...prevPres.header,
        title: nextTitle,
      },
      fallback: {
        title: nextTitle,
        text:
          'goalMl' in prevState
            ? `${Number(prevState.totalMl || 0).toLocaleString()} / ${Number(prevState.goalMl || 2500).toLocaleString()} ${String(prevState.unit || 'ml')}`
            : prevPres.fallback?.text || nextTitle,
      },
    },
    updatedAt: new Date().toISOString(),
  };

  saveHomeCard(updatedCard);
  sseBroker.broadcastUserEvent('home_panel_updated', { card: updatedCard });
  sseBroker.broadcastUserEvent('home_cards_updated', { cardId: updatedCard.id });
  return { ok: true, card: updatedCard, changes };
}

export function removeHomePanelLive(input: { panelId?: string; targetTitle?: string; query?: string }): {
  ok: boolean;
  removedId?: string;
  removedTitle?: string;
  remainingTitles: string[];
  error?: string;
} {
  const card = findHomePanel(input);
  if (!card) {
    return {
      ok: false,
      remainingTitles: listHomePanels().map((p) => p.title),
      error: `No Home panel matched "${input.targetTitle || input.panelId || input.query || ''}".`,
    };
  }
  const removedTitle = card.presentation?.header?.title || card.presentation?.fallback?.title || card.id;
  deleteHomeCard(card.id);
  sseBroker.broadcastUserEvent('home_panel_removed', { cardId: card.id, title: removedTitle });
  sseBroker.broadcastUserEvent('home_cards_updated', { cardId: card.id, removedId: card.id });
  return {
    ok: true,
    removedId: card.id,
    removedTitle,
    remainingTitles: listHomePanels().map((p) => p.title),
  };
}
