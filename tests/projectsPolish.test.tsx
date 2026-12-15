import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectsView } from '../src/components/ProjectsView';
import type { ProjectItem } from '../shared/types';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const src = () => read('src/components/ProjectsView.tsx');
const sliceBetween = (s: string, a: string, b: string) => {
  const start = s.indexOf(a);
  const end = start >= 0 ? s.indexOf(b, start) : -1;
  return start >= 0 && end > start ? s.slice(start, end) : '';
};

const baseProject: ProjectItem = {
  id: 'p1',
  title: 'Alpha Project',
  locked: false,
  shared: false,
  conversationId: 'conv-p1',
  rootPath: '/home/anvaya/Desktop/alpha',
  updatedAt: '2026-12-14',
  createdAt: '2026-12-14',
  comments: [],
};

function makeProps(overrides: Record<string, unknown> = {}) {
  return {
    projects: [baseProject],
    activeProjectId: null as string | null,
    projectMessages: [],
    historyLength: 0,
    liveRun: { active: false, narrative: '', steps: [] },
    homeOpen: false,
    projectLockPin: '4321',
    onSelectProject: vi.fn(),
    onCreateProject: vi.fn(async () => {}),
    onUpdateProject: vi.fn(async () => {}),
    onSendProjectMessage: vi.fn(async () => {}),
    onOpenSite: vi.fn(),
    onSubmitChoices: vi.fn(),
    onToggleActionItem: vi.fn(),
    onPayOrder: vi.fn(async () => {}),
    onEndCall: vi.fn(async () => {}),
    onOpenConnectors: vi.fn(),
    onOpenCreatePanel: vi.fn(),
    onConnectConnector: vi.fn(),
    ...overrides,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const render = (props: any) => renderToStaticMarkup(<ProjectsView {...props} />);

describe('Projects rail rows — Mark measured 248x58 radius-12 (item 7)', () => {
  it('rail is 256px with 8px right inset = 248px rows, 58px tall, radius 12', () => {
    const rail = sliceBetween(src(), '<aside', '</aside>');
    expect(rail).toContain('w-[256px]');
    expect(rail).toContain('pr-2'); // 256 - 8 = 248 content box for rows
    expect(rail.match(/!h-\[58px\]/g)?.length).toBeGreaterThanOrEqual(2);
    expect(rail.match(/rounded-\[12px\]/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('New project is a ghost row: transparent at rest, wash on hover, muted text', () => {
    const rail = sliceBetween(src(), '<aside', '</aside>');
    const newBtn = sliceBetween(rail, 'data-testid="new-project-nav-btn"', 'onClick');
    // The ghost classes live on the className line just above the testid.
    const above = rail.slice(Math.max(0, rail.indexOf('New project') - 400), rail.indexOf('New project'));
    expect(above).toContain('bg-transparent');
    expect(above).toContain('text-[var(--text-secondary)]');
    expect(above).toContain('hover:bg-[var(--hover-wash)]');
    expect(above).not.toContain('bg-[var(--fill-tertiary)]');
    expect(newBtn + above).toContain('new-project-nav-btn');
  });

  it('empty state renders the ghost New project row + filled active rows at 58px', () => {
    const html = render(makeProps());
    expect(html).toContain('data-testid="new-project-nav-btn"');
    expect(html).toContain('!h-[58px]');
    expect(html).toContain('rounded-[12px]');
    expect(html).toContain('bg-transparent');
    expect(html).toContain('data-testid="project-nav-p1"');
    expect(html).toContain('Alpha Project');
  });
});

describe('Projects empty state — white pill CTA + folder chip (item 7)', () => {
  it('Start CTA is the inverted pill: fill-primary token, rounded-full', () => {
    const form = sliceBetween(src(), 'data-testid="new-project-submit-btn"', '</form>');
    const above = src().slice(Math.max(0, src().indexOf('data-testid="new-project-submit-btn"') - 600), src().indexOf('data-testid="new-project-submit-btn"'));
    expect(above).toContain('rounded-full bg-[var(--fill-primary)] text-[var(--fill-primary-on)]');
    expect(form).toContain('new-project-submit-btn');
  });

  it('fill-primary token is near-white in dark and near-black in light (inverted pill both themes)', () => {
    const tokens = read('src/styles/tokens.css');
    const vals = [...tokens.matchAll(/--fill-primary:\s*(rgb\([^)]+\))/g)].map((m) => m[1]);
    expect(vals).toContain('rgb(247, 248, 250)'); // dark theme: white pill
    expect(vals).toContain('rgb(18, 20, 26)'); // light theme: dark pill, light text
    const onVals = [...tokens.matchAll(/--fill-primary-on:\s*(rgb\([^)]+\))/g)].map((m) => m[1]);
    expect(onVals).toContain('rgb(18, 20, 26)');
    expect(onVals).toContain('rgb(250, 250, 252)');
  });

  it('renders Start CTA and a folder chip with the display path', () => {
    const html = render(makeProps());
    expect(html).toContain('data-testid="new-project-submit-btn"');
    expect(html).toContain('Start');
    expect(html).toContain('data-testid="project-dir-picker-btn"');
    expect(html).toContain('Folder:');
    expect(html).toContain('~/Desktop');
  });

  it('folder chip exists in the project header too and truncates instead of overflowing', () => {
    const header = sliceBetween(src(), 'Project Action Header', 'Split Content');
    expect(header.match(/project-dir-picker-btn/g)?.length).toBeGreaterThanOrEqual(1);
    expect(header).toContain('max-w-[42vw]');
    expect(header).toContain('min-w-0 truncate');
    expect(src()).toContain('data-testid="project-dir-picker-btn"');
  });
});

describe('Projects lock gate (item 7) + route back from a narrow locked project', () => {
  it('locked project shows the gate with a Back to projects route to the list', () => {
    const locked = { ...baseProject, locked: true };
    const html = render(makeProps({ projects: [locked], activeProjectId: 'p1' }));
    expect(html).toContain('data-testid="project-lock-gate"');
    expect(html).toContain('data-testid="locked-project-back-btn"');
    expect(html).toContain('Back to projects');
    expect(html).toContain('Enter PIN');
    expect(html).toContain('Unlock Project');
  });

  it('back button returns to the project list (onSelectProject(null))', () => {
    const s = src();
    const idx = s.indexOf('data-testid="locked-project-back-btn"');
    const gate = s.slice(Math.max(0, idx - 420), idx + 60);
    expect(gate).toContain('onSelectProject(null)');
    expect(gate).toContain('ArrowLeft01Icon');
  });

  it('PIN check is unchanged: custom pin or 1234 default, unlock adds to unlockedIds', () => {
    const gate = sliceBetween(src(), 'project-lock-gate', 'Project Action Header');
    expect(gate).toContain("pinEntry === (projectLockPin || '1234')");
    expect(gate).toContain('setUnlockedIds');
    expect(gate).toContain('Incorrect PIN');
    expect(gate).toContain('text-[var(--system-red)]');
    expect(gate).not.toContain('text-rose-400');
  });

  it('unlocked project header also has a narrow-only back route (rail is hidden on phones)', () => {
    const header = sliceBetween(src(), 'Project Action Header', 'Split Content');
    expect(header).toContain('data-testid="project-back-btn"');
    expect(header).toContain('sm:hidden');
    expect(header).toContain('aria-label="Back to projects"');
    expect(header).toContain('onSelectProject(null)');
  });
});

describe('Projects Preview below the split-pane breakpoint (follow-up queue)', () => {
  const pageProject = { ...baseProject, pageHtml: '<html>hi</html>', pageTitle: 'Alpha Page' };

  it('preview is stacked (42% height) below xl and side-by-side at xl — never hidden, never overlay', () => {
    const s = src();
    expect(s).not.toContain('className="hidden xl:flex'); // old below-xl hidden gate (note: overflow-hidden xl:flex-row is fine)
    const wrap = s.slice(s.indexOf('data-testid="project-page-preview"') - 220, s.indexOf('data-testid="project-page-preview"'));
    expect(wrap).toContain('h-[42%]');
    expect(wrap).toContain('xl:w-[44%]');
    expect(wrap).toContain('xl:max-w-[520px]');
    expect(wrap).toContain('xl:border-l');
    expect(wrap).not.toContain('absolute');
    const split = sliceBetween(s, 'Split Content', 'Directory Browser Modal');
    expect(split).toContain('flex-col');
    expect(split).toContain('xl:flex-row');
  });

  it('renders the preview pane with its iframe below xl classes and no hidden gate', () => {
    const html = render(makeProps({ projects: [pageProject], activeProjectId: 'p1' }));
    expect(html).toContain('data-testid="project-page-preview"');
    expect(html).toContain('h-[42%]');
    expect(html).toContain('xl:w-[44%]');
    const wrapStart = html.lastIndexOf('<div', html.indexOf('data-testid="project-page-preview"'));
    const wrapTag = html.slice(wrapStart, html.indexOf('data-testid="project-page-preview"'));
    expect(wrapTag).not.toContain('hidden');
    expect(html).toContain('/api/site/p1');
    expect(html).toContain('Alpha Page');
  });

  it('Preview toggle is named for phones and reports expanded state', () => {
    const toggle = sliceBetween(src(), 'setShowPageSplit((s) => !s)', '</ButtonGroupItem>');
    expect(toggle).toContain('Hide page preview');
    expect(toggle).toContain('aria-expanded={showPageSplit}');
    const html = render(makeProps({ projects: [pageProject], activeProjectId: 'p1' }));
    expect(html).toContain('data-testid="project-preview-toggle"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('aria-label="Hide page preview"');
  });

  it('a project without a page renders no preview pane or toggle', () => {
    const html = render(makeProps({ projects: [baseProject], activeProjectId: 'p1' }));
    expect(html).not.toContain('project-page-preview');
    expect(html).not.toContain('project-preview-toggle');
  });
});

describe('Projects at phone widths — no covered content', () => {
  it('SiteViewer comments stack below the page on phones instead of covering it', () => {
    const s = src();
    const viewer = s.slice(s.indexOf('export const SiteViewer'));
    expect(viewer).toContain('flex-col sm:flex-row');
    expect(viewer).toContain('max-h-[48dvh]');
    expect(viewer).toContain('sm:w-80');
    expect(viewer).toContain('sm:border-l');
  });

  it('mobile project chips show the lock glyph and truncate long titles', () => {
    const chips = sliceBetween(src(), 'Mobile quick nav', 'new-project-prompt-input');
    expect(chips).toContain('p.locked');
    expect(chips).toContain('LockIcon');
    expect(chips).toContain('min-w-0 truncate');
    expect(chips).toContain('max-w-full');
  });

  it('empty-state prompt input can shrink (min-w-0) instead of pushing Start off a 320px screen', () => {
    expect(src()).toContain('className="min-w-0 flex-1"');
  });
});
