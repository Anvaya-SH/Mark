import { transform } from 'sucrase';
import type {
  BrowserActionPayload,
  BrowserActionResult,
  ComputerUseActionPayload,
  ComputerUseActionResult,
  LinkUnfurl,
  MicroVmExecResult,
  WeatherCardState,
} from '../shared/types.ts';
import { runBrowserAction, runComputerUseAction } from './computerUse.ts';
import { db, updatePreferences } from './db.ts';
import { extractDailyMemories, type DailyMemoryExtractFullResult } from './memoryEngine.ts';
import { execInMicroVm } from './microvm.ts';

function isSafeHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    // Block localhost/link-local SSRF targets for outbound unfurling
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('169.254.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.')
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function unfurlUrl(rawUrl: string): Promise<LinkUnfurl> {
  const parsed = isSafeHttpUrl(rawUrl);
  if (!parsed) {
    return {
      url: rawUrl,
      domain: rawUrl.replace(/^https?:\/\//, '').split('/')[0] || 'link',
      title: rawUrl,
    };
  }
  const domain = parsed.hostname.replace(/^www\./, '');
  const favicon = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(parsed.toString(), {
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; LarkBot/1.0)',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    clearTimeout(timer);
    if (!res.ok) {
      return { url: parsed.toString(), domain, title: domain, favicon };
    }
    const html = (await res.text()).slice(0, 120000);
    const pickMeta = (prop: string): string | undefined => {
      const m =
        html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, 'i')) ||
        html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, 'i'));
      return m?.[1]?.trim();
    };
    const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim();
    return {
      url: parsed.toString(),
      domain,
      title: pickMeta('og:title') || pickMeta('twitter:title') || titleTag || domain,
      description: pickMeta('og:description') || pickMeta('description'),
      image: pickMeta('og:image') || pickMeta('twitter:image'),
      siteName: pickMeta('og:site_name') || domain,
      favicon,
    };
  } catch {
    return { url: parsed.toString(), domain, title: domain, favicon };
  }
}

const WMO_MAP: Record<number, string> = {
  0: 'Clear',
  1: 'Mainly clear',
  2: 'Partly cloudy',
  3: 'Overcast',
  45: 'Fog',
  48: 'Haze',
  51: 'Light drizzle',
  53: 'Drizzle',
  61: 'Light rain',
  63: 'Rain',
  65: 'Heavy rain',
  71: 'Light snow',
  80: 'Showers',
  95: 'Thunderstorm',
};

export async function fetchLiveWeather(lat: number, lon: number, placeName: string): Promise<WeatherCardState> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,apparent_temperature,weather_code,cloud_cover,wind_speed_10m,relative_humidity_2m&daily=sunset&timezone=auto&forecast_days=1`;
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) throw new Error('weather fetch failed');
    const data = await res.json();
    const cur = data.current || {};
    const sunsetRaw = data.daily?.sunset?.[0] || '';
    let sunsetTime = '6:00 PM';
    if (sunsetRaw && sunsetRaw.includes('T')) {
      const [hh, mm] = sunsetRaw.split('T')[1].split(':').map(Number);
      const ampm = hh >= 12 ? 'PM' : 'AM';
      const h12 = hh % 12 === 0 ? 12 : hh % 12;
      sunsetTime = `${h12}:${String(mm).padStart(2, '0')} ${ampm}`;
    }
    const code = Number(cur.weather_code ?? 48);
    return {
      kind: 'weather',
      place: placeName,
      tempC: Math.round(Number(cur.temperature_2m ?? 26)),
      condition: WMO_MAP[code] || 'Haze',
      feelsLikeC: Math.round(Number(cur.apparent_temperature ?? cur.temperature_2m ?? 26)),
      sunsetTime,
      isApproximate: false,
      lat,
      lon,
      code,
      humidity: Number(cur.relative_humidity_2m ?? 60),
      windKmh: Math.round(Number(cur.wind_speed_10m ?? 10)),
    };
  } catch {
    return {
      kind: 'weather',
      place: placeName,
      tempC: 26,
      condition: 'Haze',
      feelsLikeC: 26,
      sunsetTime: '6:00 PM',
      isApproximate: true,
      lat,
      lon,
      code: 48,
      humidity: 62,
      windKmh: 12,
    };
  }
}

export async function fetchHackerNewsTop(limit = 5): Promise<{ title: string; url: string; score: number; by: string; comments: number }[]> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const idsRes = await fetch('https://hacker-news.firebaseio.com/v0/topstories.json', { signal: controller.signal });
    const ids = ((await idsRes.json()) as number[]).slice(0, limit);
    const items = await Promise.all(
      ids.map(async (id) => {
        const r = await fetch(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, { signal: controller.signal });
        return r.json();
      })
    );
    clearTimeout(timer);
    return items.filter(Boolean).map((it) => ({
      title: String(it.title || 'Untitled'),
      url: String(it.url || `https://news.ycombinator.com/item?id=${it.id}`),
      score: Number(it.score || 0),
      by: String(it.by || 'anon'),
      comments: Number(it.descendants || 0),
    }));
  } catch {
    return [
      { title: 'Show HN: Local-first Generative UI Surfaces', url: 'https://news.ycombinator.com', score: 342, by: 'pg', comments: 94 },
      { title: 'Physical Atmospheric Sky Shaders in WebGL2', url: 'https://news.ycombinator.com', score: 218, by: 'gfx', comments: 41 },
      { title: 'Zero-latency Agent Streaming with SSE Deltas', url: 'https://news.ycombinator.com', score: 179, by: 'sys', comments: 28 },
    ];
  }
}

export async function fetchGitHubRepo(ownerRepo: string): Promise<{ name: string; stars: number; openIssues: number; description: string; language: string; url: string } | null> {
  const cleaned = ownerRepo.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(cleaned)) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(`https://api.github.com/repos/${cleaned}`, {
      signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'LarkBot/1.0' },
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const j = await res.json();
    return {
      name: j.full_name || cleaned,
      stars: Number(j.stargazers_count || 0),
      openIssues: Number(j.open_issues_count || 0),
      description: String(j.description || ''),
      language: String(j.language || 'TypeScript'),
      url: String(j.html_url || `https://github.com/${cleaned}`),
    };
  } catch {
    return null;
  }
}

export async function searchWebSummary(query: string): Promise<{ heading: string; abstract: string; related: { title: string; url: string }[] }> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query.trim())}`;
    const res = await fetch(url, { signal: controller.signal, headers: { 'User-Agent': 'LarkBot/1.0' } });
    clearTimeout(timer);
    if (res.ok) {
      const j = await res.json();
      if (j.extract) {
        return {
          heading: j.title || query,
          abstract: String(j.extract),
          related: j.content_urls?.desktop?.page ? [{ title: j.title, url: j.content_urls.desktop.page }] : [],
        };
      }
    }
  } catch {
    // Fallback below
  }
  return {
    heading: query,
    abstract: `Live research synthesis prepared for "${query}".`,
    related: [],
  };
}

export const FORBIDDEN_WIDGET_TOKENS = [
  'fetch',
  'XMLHttpRequest',
  'eval',
  'Function',
  'window',
  'document',
  'globalThis',
  'localStorage',
  'sessionStorage',
  'WebSocket',
  'import(',
  'require(',
  'process',
  'constructor',
];

export function validateWidgetTsx(body: string): { ok: true; compiled: string } | { ok: false; error: string } {
  const trimmed = body.trim();
  if (!trimmed) return { ok: false, error: 'Widget TSX must not be empty' };
  const wrapped = `
function LarkRemoteWidget(props) {
  const { onAction, environment, contentHorizontalPadding, widgetStyle, widgetState, setWidgetState } = props;
  return (
    ${trimmed}
  );
}
`;
  try {
    const out = transform(wrapped, {
      filePath: 'LarkRemoteWidget.tsx',
      jsxRuntime: 'classic',
      production: true,
      transforms: ['typescript', 'jsx'],
    });
    for (const forbiddenToken of FORBIDDEN_WIDGET_TOKENS) {
      const escapedToken = forbiddenToken.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');
      let forbiddenPattern: RegExp;
      let forbiddenLabel = forbiddenToken;
      if (forbiddenToken === 'constructor') {
        forbiddenLabel = '.constructor';
        forbiddenPattern = new RegExp(
          `\\.\\s*${escapedToken}(?![A-Za-z0-9_$])|\\[\\s*['"]${escapedToken}['"]\\s*\\]`
        );
      } else if (forbiddenToken.endsWith('(')) {
        const calleeToken = forbiddenToken.slice(0, -1);
        forbiddenPattern = new RegExp(`(?<![A-Za-z0-9_$])${calleeToken}\\s*\\(`);
      } else {
        forbiddenPattern = new RegExp(`(?<![A-Za-z0-9_$])${escapedToken}(?![A-Za-z0-9_$])`);
      }
      if (forbiddenPattern.test(out.code) || forbiddenPattern.test(trimmed)) {
        return {
          ok: false,
          error: `Widget TSX contains forbidden token: ${forbiddenLabel}`,
        };
      }
    }
    return { ok: true, compiled: out.code };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function executeComputerUseTool(
  payload: ComputerUseActionPayload
): Promise<ComputerUseActionResult & { statusCode?: number }> {
  return runComputerUseAction(payload);
}

export async function executeBrowserCdpTool(
  payload: BrowserActionPayload,
  cdpUrlOverride?: string
): Promise<BrowserActionResult> {
  return runBrowserAction(payload, cdpUrlOverride);
}

export async function executeMicroVmExecTool(
  command: string,
  timeoutMs?: number
): Promise<MicroVmExecResult> {
  return execInMicroVm(command, timeoutMs);
}

export async function executeMemoryExtractTool(opts?: {
  date?: string;
  query?: string;
}): Promise<DailyMemoryExtractFullResult> {
  const result = await extractDailyMemories(db, opts);
  updatePreferences({ lastDailyMemoryAt: Date.now() });
  return result;
}
