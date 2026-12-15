import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { ProjectsView, SiteViewer } from '../src/components/ProjectsView';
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

const longTitle = 'A very long project title that keeps going and going and going past any narrow rail';
const longPath = '/home/anvaya/Desktop/a/very/long/path/that/keeps/going/and/going';
const titleAttr = `title="${longTitle}"`;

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

describe('Projects round 2 - preview pane stacked below xl, never hidden/zero-height', () => {
  const pageProject = { ...baseProject, pageHtml: '<html>hi</html>', pageTitle: 'Alpha Page' };

  it('preview keeps h-[42%] + a 160px floor below xl and xl:min-h-0 side-by-side at xl', () => {
    const s = src();
    const wrap = s.slice(s.indexOf('data-testid="project-page-preview"') - 260, s.indexOf('data-testid="project-page-preview"'));
    expect(wrap).toContain('h-[42%]');
    expect(wrap).toContain('min-h-[160px]');
    expect(wrap).toContain('xl:min-h-0');
    expect(wrap).toContain('xl:h-auto');
    expect(wrap).toContain('xl:w-[44%]');
    expect(wrap).toContain('xl:max-w-[520px]');
    expect(wrap).toContain('xl:border-l');
    expect(wrap).not.toContain('hidden');
    expect(wrap).not.toContain('absolute');
    const split = sliceBetween(s, 'Split Content', 'Directory Browser Modal');
    expect(split).toContain('flex-col');
    expect(split).toContain('xl:flex-row');
  });

  it('renders the preview pane (no hidden gate) with its iframe for a page project', () => {
    const html = render(makeProps({ projects: [pageProject], activeProjectId: 'p1' }));
    expect(html).toContain('data-testid="project-page-preview"');
    expect(html).toContain('h-[42%]');
    expect(html).toContain('min-h-[160px]');
    const wrapStart = html.lastIndexOf('<div', html.indexOf('data-testid="project-page-preview"'));
    const wrapTag = html.slice(wrapStart, html.indexOf('data-testid="project-page-preview"'));
    expect(wrapTag).not.toContain('hidden');
    expect(html).toContain('/api/site/p1');
  });

  it('preview header title truncates with a title attr and the count stays shrink-0', () => {
    const s = src();
    expect(s).toContain('title={activeProject.pageTitle || activeProject.title}');
    const head = s.slice(s.indexOf('project-page-preview'), s.indexOf('project-page-preview') + 700);
    expect(head).toContain('min-w-0 truncate');
    expect(head).toContain('shrink-0');
  });
});

describe('Projects round 2 - locked-project back button present and narrow-reachable', () => {
  const locked = { ...baseProject, locked: true };

  it('renders the locked back button with an aria-label at every width', () => {
    const html = render(makeProps({ projects: [locked], activeProjectId: 'p1' }));
    expect(html).toContain('data-testid="locked-project-back-btn"');
    expect(html).toContain('aria-label="Back to projects"');
    expect(html).toContain('Back to projects');
    expect(html).toContain('data-testid="project-lock-gate"');
  });

  it('label collapses to the arrow at <=430px but the button itself is never hidden', () => {
    const gate = sliceBetween(src(), 'isLockedGate ?', 'project-lock-gate');
    expect(gate).toContain('data-testid="locked-project-back-btn"');
    expect(gate).toContain('aria-label="Back to projects"');
    expect(gate).toContain('onSelectProject(null)');
    expect(gate).toContain('ArrowLeft01Icon');
    expect(gate).toContain('hidden min-[430px]:inline');
    expect(gate).toContain('max-w-full shrink-0');
    expect(gate).not.toContain('sm:hidden');
  });

  it('unlocked header back arrow stays narrow-only (sm:hidden) with its aria-label', () => {
    const header = sliceBetween(src(), 'Project Action Header', 'Split Content');
    expect(header).toContain('data-testid="project-back-btn"');
    expect(header).toContain('sm:hidden');
    expect(header).toContain('aria-label="Back to projects"');
    expect(header).toContain('onSelectProject(null)');
  });
});

describe('Projects round 2 - folder chip max-w + truncate, long paths never widen layout', () => {
  it('header chip is capped (42vw / 240px), min-w-0, overflow-hidden, titled with the raw path', () => {
    const header = sliceBetween(src(), 'Project Action Header', 'Split Content');
    expect(header).toContain('max-w-[42vw]');
    expect(header).toContain('min-w-0 overflow-hidden');
    expect(header).toContain('sm:max-w-[240px]');
    expect(header).toContain("title={activeProject.rootPath || 'Set project storage directory'}");
    expect(header).toContain('min-w-0 flex-1 truncate');
  });

  it('empty-state chip is capped (full-width at phones, 320px above), titled, and truncates', () => {
    const s = src();
    const chip = s.slice(Math.max(0, s.indexOf('Folder: {formatDisplayPath(selectedRootPath)}') - 420), s.indexOf('Folder: {formatDisplayPath(selectedRootPath)}'));
    expect(chip).toContain('max-w-full min-w-0 overflow-hidden');
    expect(chip).toContain('sm:max-w-[320px]');
    expect(chip).toContain('title={selectedRootPath}');
    expect(s).toContain('min-w-0 flex-1 truncate">Folder:');
  });

  it('renders a long header rootPath as the chip title with the ~/ display path', () => {
    const html = render(makeProps({ projects: [{ ...baseProject, rootPath: longPath }], activeProjectId: 'p1' }));
    expect(html).toContain(`title="${longPath}"`);
    expect(html).toContain('~/Desktop/a/very/long/path/that/keeps/going/and/going');
    expect(html).toContain('data-testid="project-dir-picker-btn"');
  });

  it('empty-state chip renders the default raw path as its title', () => {
    const html = render(makeProps());
    expect(html).toContain('title="/home/anvaya/Desktop"');
    expect(html).toContain('Folder:');
    expect(html).toContain('~/Desktop');
  });
});

describe('Projects round 2 - PIN error semantics (token colour + role=alert, PIN flow unchanged)', () => {
  it('PIN error uses the --system-red token with role=alert and a stable testid', () => {
    const gate = sliceBetween(src(), 'project-lock-gate', 'Project Action Header');
    expect(gate).toContain('data-testid="project-pin-error"');
    expect(gate).toContain('role="alert"');
    expect(gate).toContain('text-[var(--system-red)]');
    expect(gate).toContain('Incorrect PIN');
    expect(gate).not.toContain('text-rose');
    expect(gate).not.toContain('text-red-');
  });

  it('PIN check itself is untouched: custom pin or 1234 default, unlock adds to unlockedIds', () => {
    const gate = sliceBetween(src(), 'project-lock-gate', 'Project Action Header');
    expect(gate).toContain("pinEntry === (projectLockPin || '1234')");
    expect(gate).toContain('setUnlockedIds');
  });

  it('no hardcoded rose/red classes remain anywhere in ProjectsView; dir error is token + alert too', () => {
    const s = src();
    expect(s).not.toContain('text-rose');
    expect(s).not.toContain('bg-rose');
    expect(s).not.toContain('text-red-');
    expect(s).toContain('bg-[var(--system-red)]/15');
    expect(s.slice(s.indexOf('{dirError}') - 220, s.indexOf('{dirError}'))).toContain('role="alert"');
  });
});

describe('Projects round 2 - long titles/paths truncate with title attr', () => {
  it('rail row carries the full title on the button and truncates the label', () => {
    const html = render(makeProps({ projects: [{ ...baseProject, title: longTitle }] }));
    expect(html).toContain(titleAttr);
    expect(html).toContain('data-testid="project-nav-p1"');
    const rail = sliceBetween(src(), '<aside', '</aside>');
    expect(rail).toContain('title={p.title}');
    expect(rail).toContain('min-w-0 truncate');
  });

  it('header title truncates with title attr', () => {
    const s = src();
    const header = sliceBetween(s, 'Project Action Header', 'Split Content');
    expect(header).toContain('title={activeProject.title}');
    expect(header).toContain('min-w-0 truncate');
    const html = render(makeProps({ projects: [{ ...baseProject, title: longTitle }], activeProjectId: 'p1' }));
    expect(html).toContain(titleAttr);
  });

  it('locked gate heading truncates with a title attr in source and markup', () => {
    const gate = sliceBetween(src(), 'project-lock-gate', 'Project Action Header');
    expect(gate).toContain('min-w-0 truncate');
    expect(gate).toContain('title={activeProject.title}');
    const html = render(makeProps({ projects: [{ ...baseProject, title: longTitle, locked: true }], activeProjectId: 'p1' }));
    expect(html).toContain('data-testid="project-lock-gate"');
    expect(html).toContain(titleAttr);
  });

  it('directory rows and footer path carry full-path titles; breadcrumbs carry segment titles', () => {
    const s = src();
    expect(s).toContain('title={entry.path}');
    expect(s).toContain('title={dirCurrentPath}');
    expect(s).toContain('title={bc.path}');
    expect(s).toContain('min-w-0 truncate" title={entry.path}');
  });
});

describe('Projects round 2 - honest empty projects list', () => {
  it('zero projects says so plainly while keeping the create form usable', () => {
    const html = render(makeProps({ projects: [] }));
    expect(html).toContain('data-testid="projects-empty-list"');
    expect(html).toContain('No projects yet');
    expect(html).toContain('data-testid="projects-empty"');
    expect(html).toContain('data-testid="new-project-submit-btn"');
    expect(html).toContain('data-testid="new-project-nav-btn"');
  });

  it('a non-empty list shows no empty-list message', () => {
    const html = render(makeProps());
    expect(html).not.toContain('projects-empty-list');
    expect(html).not.toContain('No projects yet');
  });
});

describe('Projects round 2 - SiteViewer back navigation correctness', () => {
  it('null project (Page not found) still offers a working Back to Project route', () => {
    const html = renderToStaticMarkup(
      <SiteViewer project={null} onBack={() => {}} onAddComment={async () => {}} />
    );
    expect(html).toContain('Page not found.');
    expect(html).toContain('data-testid="site-viewer-back-btn"');
    expect(html).toContain('aria-label="Back to Project"');
    expect(html).toContain('Back to Project');
  });

  it('live project back button is present, labelled, and arrow-only below 430px', () => {
    const html = renderToStaticMarkup(
      <SiteViewer project={baseProject} onBack={() => {}} onAddComment={async () => {}} />
    );
    expect(html).toContain('data-testid="site-viewer"');
    expect(html).toContain('data-testid="site-viewer-back-btn"');
    expect(html).toContain('aria-label="Back to Project"');
    const viewer = src().slice(src().indexOf('export const SiteViewer'));
    expect(viewer).toContain('hidden min-[430px]:inline');
    expect(viewer).toContain('Back to Project</span>');
  });

  it('both SiteViewer branches wire onClick={onBack} (no dead-end branch)', () => {
    const viewer = src().slice(src().indexOf('export const SiteViewer'));
    expect(viewer.match(/onClick=\{onBack\}/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('SiteViewer title truncates with a title attr', () => {
    const s = src();
    expect(s).toContain('title={project.pageTitle || project.title}');
    const html = renderToStaticMarkup(
      <SiteViewer project={{ ...baseProject, title: longTitle }} onBack={() => {}} onAddComment={async () => {}} />
    );
    expect(html).toContain(titleAttr);
  });
});

describe('Projects round 2 - measured rail geometry preserved', () => {
  it('rail stays 256px/pr-2 (=248px rows), 58px tall, radius 12', () => {
    const rail = sliceBetween(src(), '<aside', '</aside>');
    expect(rail).toContain('w-[256px]');
    expect(rail).toContain('pr-2');
    expect(rail.match(/!h-\[58px\]/g)?.length).toBeGreaterThanOrEqual(2);
    expect(rail.match(/rounded-\[12px\]/g)?.length).toBeGreaterThanOrEqual(2);
  });
});