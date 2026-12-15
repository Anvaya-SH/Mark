import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fixedWallpaperTheme, normalizeWallpaperMode } from '../shared/wallpaper.ts';
import { db, getPreferences, updatePreferences } from '../server/db.ts';

vi.hoisted(() => { process.env.MARK_DB_PATH = ':memory:'; });

describe('wallpaper preferences', () => {
  beforeEach(() => {
    db.prepare("DELETE FROM kv_store WHERE key = 'preferences'").run();
  });

  it.each([
    ['ambient', 'light', 'mountain'],
    ['ambient', 'dark', 'twilight'],
    ['ambient', 'auto', 'twilight'],
    ['kerr', 'light', 'twilight'],
    ['kerr', 'dark', 'twilight'],
    ['sky', 'dark', 'sky'],
    ['twilight', 'light', 'twilight'],
  ] as const)('reopens %s with %s appearance as %s', (wallpaperMode, theme, expected) => {
    db.prepare("INSERT INTO kv_store (key, valueJson) VALUES ('preferences', ?)").run(JSON.stringify({ wallpaperMode, theme }));
    expect(getPreferences()).toMatchObject({ wallpaperMode: expected, theme });
  });

  it('persists a night selection without changing the saved appearance or sky preview', () => {
    expect(getPreferences().wallpaperMode).toBe('twilight');
    updatePreferences({ theme: 'light', wallpaperMode: 'sky', skySimHour: 14 });
    expect(updatePreferences({ wallpaperMode: 'sky-night' })).toMatchObject({
      wallpaperMode: 'sky-night', theme: 'light', skySimHour: 14,
    });
    expect(getPreferences().wallpaperMode).toBe('sky-night');
    expect(updatePreferences({ wallpaperMode: 'sky' })).toMatchObject({ theme: 'light', skySimHour: 14 });
  });

  it('assigns a fixed appearance only to Mountain and Live Sky at Night', () => {
    expect(fixedWallpaperTheme('mountain')).toBe('light');
    expect(fixedWallpaperTheme('sky-night')).toBe('dark');
    expect(fixedWallpaperTheme('twilight')).toBeUndefined();
    expect(fixedWallpaperTheme('sky')).toBeUndefined();
    expect(normalizeWallpaperMode('obsolete', 'dark')).toBe('twilight');
  });
});
