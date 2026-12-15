// Only path data crosses the model/UI boundary. Never interpolate an SVG document.
export function validPanelPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const path = value.trim();
  if (path.length === 0 || path.length > 768) return;
  if (/^[Mm][\s,\d.+-]+(?:[LlHhVvCcSsQqTtAaZz][MmLlHhVvCcSsQqTtAaZz\s,\d.+-]*)?$/.test(path)) return path;
}

const DROP_PATH = 'M12 2C10 6 5 10 5 14a7 7 0 0 0 14 0c0-4-5-8-7-12ZM9 14q0 3 3 3';
const CHECKLIST_PATH = 'M3 6l2 2 4-5M3 17l2 2 4-5M12 6h9M12 17h9';
const CLOCK_PATH = 'M5 3h14M5 21h14M7 3v4c0 3 5 4 5 5s-5 2-5 5v4M17 3v4c0 3-5 4-5 5s5 2 5 5v4';
const TARGET_PATH = 'M20 10a8.5 8.5 0 1 1-6-6M16 12a4 4 0 1 1-4-4M12 12l9-9M17 3v4h4';
const FLAME_PATH = 'M12 2c1 4-3 5.5-3 9a3 3 0 0 0 6 0c0-1.5-.5-2.5-1-3.5 2 1.2 3 3 3 5A5 5 0 0 1 7 12.5C7 7 12 5 12 2Z';
const CART_PATH = 'M3 4h2l2.5 12.5a2 2 0 0 0 2 1.6h9a2 2 0 0 0 2-1.6L22 7H6M9.5 21a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3ZM18 21a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z';
const GITHUB_PATH = 'M7 4 4 3v4M17 4l3 3v5a8 6 0 1 1-16 0a8 6 0 0 1 16 0ZM9.5 13h.01M14.5 13h.01M9 17q3 2 6 0';

// An explicitly chosen symbol (the homePanels icon enum: drop, flame,
// github, cart, clock, plus the checklist/target defaults) is authoritative.
// 'spark' is the generic default on free-form panels, so it stays weak and
// only applies when the title itself matches nothing recognisable.
const STRONG_SYMBOL_PATHS: Record<string, string> = {
  drop: DROP_PATH,
  flame: FLAME_PATH,
  github: GITHUB_PATH,
  cart: CART_PATH,
  clock: CLOCK_PATH,
  checklist: CHECKLIST_PATH,
  target: TARGET_PATH,
};

// Legacy panels and models that omit a drawing still get a recognizable mark.
// Specific topics are tested before the generic ones (clock/time,
// checklist/plan/tasks, goal): a bare "plan" or "time" substring must not
// beat a recognisable subject like a flight, a workout or a meal. The
// cart/plan alternatives are word-boundaried so "planet" and "cartography"
// do not match.
function topicIconPath(topic: string): string | undefined {
  if (/birthday|anniversary|cake/i.test(topic)) return 'M3 20h18M4 20v-8q0-2 2-2h12q2 0 2 2v8M4 14q2 4 4 0q2 4 4 0q2 4 4 0q2 4 4 0M8 10V7m4 3V6m4 4V7M12 2l-1 2';
  if (/water|hydrat|drop/i.test(topic)) return DROP_PATH;
  if (/read|book|study/i.test(topic)) return 'M12 6Q8 3 2 5v14q6-2 10 1q4-3 10-1V5q-6-2-10 1v14';
  if (/flight|plane|travel|trip|journey|vacation/i.test(topic)) return 'M22 2l-11 11M22 2l-7 20-4-9-9-4 20-7Z';
  if (/calendar|event|appointment|deadline/i.test(topic)) return 'M4 5h16v15H4zM4 10h16M8 3v4M16 3v4';
  if (/\b(?:carts?|shop|shopping|store|buy|grocery|groceries)\b/i.test(topic)) return CART_PATH;
  if (/github/i.test(topic)) return GITHUB_PATH;
  if (/money|wallet|bank|budget|payment|expense|invoice|finance|price|spend|bill/i.test(topic)) return 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM9.5 9.2c.6-1 1.4-1.4 2.5-1.4 1.4 0 2.5.8 2.5 2 0 2.8-5 1.8-5 4.4 0 1.2 1.1 2 2.6 2 1.2 0 2.1-.5 2.7-1.5M12 5.5v13';
  if (/flame|fire|workout|streak|exercise|gym/i.test(topic)) return FLAME_PATH;
  if (/heart|health|medical|doctor|yoga|sleep/i.test(topic)) return 'M12 20.5S5 16 3.5 11.5A4.8 4.8 0 0 1 12 6.5a4.8 4.8 0 0 1 8.5 5C19 16 12 20.5 12 20.5Z';
  if (/music|song|playlist|album|spotify/i.test(topic)) return 'M9 18V5l11-2v12M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm11 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z';
  if (/mail|email|inbox|message/i.test(topic)) return 'M3 6h18v12H3zM3.5 7l8.5 6 8.5-6';
  if (/phone|call/i.test(topic)) return 'M5 3h4l1.5 4.5L8 10a13 13 0 0 0 6 6l2.5-2.5L21 15v4a2 2 0 0 1-2.2 2A18 18 0 0 1 3 5.2 2 2 0 0 1 5 3Z';
  if (/home|house|apartment|rent|mortgage/i.test(topic)) return 'M3 11l9-7 9 7M5.5 9.5V20h13V9.5M9.5 20v-5h5v5';
  if (/chart|graph|stat|metric|dashboard|analytics/i.test(topic)) return 'M3 3v17a1 1 0 0 0 1 1h17M8 17v-6M13 17V7M18 17v-9';
  if (/camera|photo|picture|image|video/i.test(topic)) return 'M4 8h3l2-2.5h6L17 8h3a1 1 0 0 1 1 1v10H3V9a1 1 0 0 1 1-1ZM12 17a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z';
  if (/search|find|lookup|discover/i.test(topic)) return 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14ZM20 20l-3.8-3.8';
  if (/lock|password|security|vault|secret|privacy/i.test(topic)) return 'M6 11V8a6 6 0 0 1 12 0v3M5 11h14a1 1 0 0 1 1 1v8H4v-8a1 1 0 0 1 1-1ZM12 14.5v2.5';
  if (/setting|gear|config|preference|option/i.test(topic)) return 'M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.2 2.2M16.2 16.2l2.2 2.2M18.4 5.6l-2.2 2.2M7.8 16.2l-2.2 2.2M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z';
  if (/bell|remind|notification|alert/i.test(topic)) return 'M6 16v-5a6 6 0 0 1 12 0v5l1.5 3h-15L6 16ZM10 21a2 2 0 0 0 4 0';
  if (/coffee|cafe|restaurant|recipe|cook|food|meal|tea|breakfast|lunch|dinner/i.test(topic)) return 'M5 10h13v4a5 5 0 0 1-5 5h-3a5 5 0 0 1-5-5v-4ZM18 11h1.2a2.8 2.8 0 0 1 0 5.6H18M8.5 3.5V7M12.5 3.5V7';
  if (/weather|sunny|forecast|temperature|rain|snow|storm|cloud/i.test(topic)) return 'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10ZM12 2v2M12 20v2M2 12h2M20 12h2M4.5 4.5l1.4 1.4M18.1 18.1l1.4 1.4M19.5 4.5l-1.4 1.4M5.9 18.1l-1.4 1.4';
  if (/gift|present|reward/i.test(topic)) return 'M4 11h16v9H4zM3 7h18v4H3zM12 7v13M12 7H7.5a2.5 2.5 0 1 1 0-5c1.8 0 4.5 3 4.5 5Zm0 0h4.5a2.5 2.5 0 1 0 0-5c-1.8 0-4.5 3-4.5 5Z';
  if (/star|favorite|favourite|bookmark/i.test(topic)) return 'M12 3l2.7 5.6 6.1.8-4.4 4.2 1.1 6L12 16.9l-5.5 2.7 1.1-6L3.2 9.4l6.1-.8L12 3Z';
  if (/bug|debug|code|coding|develop/i.test(topic)) return 'M8 6l-5 6 5 6M16 6l5 6-5 6M13.5 4l-3 16';
  if (/user|contact|person|people|friend|family/i.test(topic)) return 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8ZM5 20a7 7 0 0 1 14 0';
  if (/globe|website|internet|online/i.test(topic)) return 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3.5 12h17M12 3c2.4 2.6 3.6 5.7 3.6 9s-1.2 6.4-3.6 9c-2.4-2.6-3.6-5.7-3.6-9S9.6 5.6 12 3Z';
  if (/countdown|clock|timer|time/i.test(topic)) return CLOCK_PATH;
  if (/\b(?:checklist|tasks?|todos?|plans?|planning)\b/i.test(topic)) return CHECKLIST_PATH;
  if (/goal|track|target/i.test(topic)) return TARGET_PATH;
}

export function panelIconPath(title: unknown, symbol?: unknown): string {
  const safeTitle = typeof title === 'string' ? title : '';
  const safeSymbol = typeof symbol === 'string' ? symbol.trim().toLowerCase() : '';
  const strong = STRONG_SYMBOL_PATHS[safeSymbol];
  if (strong) return strong;
  // A chosen symbol that names a topic (heart, music, ...) is authoritative
  // over title substrings; 'spark' matches no topic here, so it stays weak.
  if (safeSymbol) {
    const fromSymbol = topicIconPath(safeSymbol);
    if (fromSymbol) return fromSymbol;
  }
  const topic = safeTitle + ' ' + safeSymbol;
  const fromTopic = topicIconPath(topic);
  if (fromTopic) return fromTopic;
  if (safeSymbol === 'spark' || safeSymbol === 'sparkles' || /spark|idea|inspir/i.test(topic)) return 'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3ZM19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z';
  // A stable constellation, keyed to the title rather than a shared sparkle.
  let seed = 0;
  for (const ch of safeTitle) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  return [0, 1, 2, 3, 4].map((i) => {
    const h = 3 + ((seed >>> (i * 5)) % 7);
    return 'M' + (4 + i * 4) + ' ' + (12 - h) + 'v' + (h * 2);
  }).join('');
}
