import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCommandIntent, parseUtteranceControl } from './ultronControl';
import {
  DEFAULT_ACCESSIBILITY_SETTINGS,
  applyAccessibilityClasses,
  clampOverlayPercent,
  loadAccessibilitySettings,
  saveAccessibilitySettings,
} from './accessibility';

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('Tamil, Tanglish, and Companion command safety parsing', () => {
  it('recognizes Tamil and Tanglish stop commands before AI inference', () => {
    for (const phrase of ['நிறுத்து', 'போதும்', 'வேண்டாம்', 'niruthu', 'stop pannu', 'wait pannu', 'pothum']) {
      expect(parseUtteranceControl(phrase)).toEqual({ kind: 'stop' });
      expect(parseCommandIntent(phrase)).toEqual({ kind: 'stop', releaseMic: false });
    }
  });

  it('recognizes hard-stop manual takeover phrases in English, Tamil, and Tanglish', () => {
    for (const phrase of [
      'Stop. I want to do this myself.',
      'mic off pannu',
      'naan pathukuren',
      'நான் பார்த்துக்கிறேன்',
    ]) {
      expect(parseCommandIntent(phrase)).toEqual({ kind: 'stop', releaseMic: true });
    }
  });

  it('parses natural and Tanglish mid-task redirect instructions', () => {
    expect(parseCommandIntent('maathi sei open settings')).toEqual({
      kind: 'redirect',
      instruction: 'open settings',
    });
    expect(parseCommandIntent('illa, check the logs')).toEqual({
      kind: 'redirect',
      instruction: 'check the logs',
    });
  });

  it('routes Desktop Companion navigation intents cleanly', () => {
    expect(parseCommandIntent('/companion')).toEqual({
      kind: 'navigate',
      path: '/companion',
      label: 'Desktop Companion',
    });
    expect(parseCommandIntent('Ultron open desktop companion')).toEqual({
      kind: 'navigate',
      path: '/companion',
      label: 'Desktop Companion',
    });
  });
});

describe('Accessibility settings persistence and DOM application', () => {
  let classes: Set<string>;

  beforeEach(() => {
    classes = new Set<string>();
    vi.stubGlobal('localStorage', makeMemoryStorage());
    vi.stubGlobal('document', {
      documentElement: {
        classList: {
          toggle(name: string, force?: boolean) {
            if (force === undefined) {
              if (classes.has(name)) classes.delete(name);
              else classes.add(name);
            } else if (force) {
              classes.add(name);
            } else {
              classes.delete(name);
            }
          },
          contains(name: string) {
            return classes.has(name);
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('persists and reloads accessibility settings with safe bounds', () => {
    saveAccessibilitySettings({
      ...DEFAULT_ACCESSIBILITY_SETTINGS,
      highContrast: true,
      largeControls: true,
      fontSizeScale: 'xlarge',
      reducedMotion: true,
      switchAccess: true,
      mouseSpeed: 99,
    });
    const loaded = loadAccessibilitySettings();
    expect(loaded.highContrast).toBe(true);
    expect(loaded.largeControls).toBe(true);
    expect(loaded.fontSizeScale).toBe('xlarge');
    expect(loaded.reducedMotion).toBe(true);
    expect(loaded.switchAccess).toBe(true);
    expect(loaded.mouseSpeed).toBe(2.0);
  });

  it('applies accessibility CSS classes to documentElement', () => {
    applyAccessibilityClasses({
      ...DEFAULT_ACCESSIBILITY_SETTINGS,
      highContrast: true,
      largeControls: true,
      fontSizeScale: 'large',
      reducedMotion: true,
      switchAccess: true,
    });
    expect(classes.has('a11y-high-contrast')).toBe(true);
    expect(classes.has('a11y-large-controls')).toBe(true);
    expect(classes.has('a11y-font-lg')).toBe(true);
    expect(classes.has('a11y-font-xl')).toBe(false);
    expect(classes.has('a11y-reduced-motion')).toBe(true);
    expect(classes.has('a11y-switch-access')).toBe(true);
  });

  it('clamps visual overlay coordinates within safe viewport percentages', () => {
    expect(clampOverlayPercent(-25)).toBe(4);
    expect(clampOverlayPercent(150)).toBe(96);
    expect(clampOverlayPercent(Number.NaN)).toBe(50);
    expect(clampOverlayPercent(42.34)).toBe(42.3);
  });
});
