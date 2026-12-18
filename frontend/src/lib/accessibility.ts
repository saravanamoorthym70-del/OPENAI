export type FontSizeScale = 'normal' | 'large' | 'xlarge';
export type OverlayPosition = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
export type InteractionSpeed = 'slow' | 'normal' | 'fast';
export type TakeoverSensitivity = 'low' | 'medium' | 'high';

export interface AccessibilitySettings {
  fontSizeScale: FontSizeScale;
  highContrast: boolean;
  largeControls: boolean;
  reducedMotion: boolean;
  switchAccess: boolean;
  screenReaderAnnouncements: boolean;
  overlayEnabled: boolean;
  overlayPosition: OverlayPosition;
  interactionSpeed: InteractionSpeed;
  mouseSpeed: number; // 0.5x to 2.0x
  manualTakeoverSensitivity: TakeoverSensitivity;
}

export const DEFAULT_ACCESSIBILITY_SETTINGS: AccessibilitySettings = {
  fontSizeScale: 'normal',
  highContrast: false,
  largeControls: false,
  reducedMotion: false,
  switchAccess: false,
  screenReaderAnnouncements: true,
  overlayEnabled: true,
  overlayPosition: 'top-right',
  interactionSpeed: 'normal',
  mouseSpeed: 1.0,
  manualTakeoverSensitivity: 'high',
};

const STORAGE_KEY = 'ultron_accessibility_settings_v1';

export function loadAccessibilitySettings(): AccessibilitySettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_ACCESSIBILITY_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<AccessibilitySettings>;
    return {
      fontSizeScale:
        parsed.fontSizeScale === 'large' || parsed.fontSizeScale === 'xlarge'
          ? parsed.fontSizeScale
          : 'normal',
      highContrast: Boolean(parsed.highContrast),
      largeControls: Boolean(parsed.largeControls),
      reducedMotion: Boolean(parsed.reducedMotion),
      switchAccess: Boolean(parsed.switchAccess),
      screenReaderAnnouncements: parsed.screenReaderAnnouncements !== false,
      overlayEnabled: parsed.overlayEnabled !== false,
      overlayPosition:
        parsed.overlayPosition === 'top-left' ||
        parsed.overlayPosition === 'bottom-left' ||
        parsed.overlayPosition === 'bottom-right'
          ? parsed.overlayPosition
          : 'top-right',
      interactionSpeed:
        parsed.interactionSpeed === 'slow' || parsed.interactionSpeed === 'fast'
          ? parsed.interactionSpeed
          : 'normal',
      mouseSpeed:
        typeof parsed.mouseSpeed === 'number' && Number.isFinite(parsed.mouseSpeed)
          ? Math.max(0.5, Math.min(2.0, parsed.mouseSpeed))
          : 1.0,
      manualTakeoverSensitivity:
        parsed.manualTakeoverSensitivity === 'low' || parsed.manualTakeoverSensitivity === 'medium'
          ? parsed.manualTakeoverSensitivity
          : 'high',
    };
  } catch {
    return { ...DEFAULT_ACCESSIBILITY_SETTINGS };
  }
}

export function saveAccessibilitySettings(settings: AccessibilitySettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore private-mode storage quota errors
  }
}

export function applyAccessibilityClasses(settings: AccessibilitySettings): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('a11y-high-contrast', settings.highContrast);
  root.classList.toggle('a11y-large-controls', settings.largeControls);
  root.classList.toggle('a11y-font-lg', settings.fontSizeScale === 'large');
  root.classList.toggle('a11y-font-xl', settings.fontSizeScale === 'xlarge');
  root.classList.toggle('a11y-reduced-motion', settings.reducedMotion);
  root.classList.toggle('a11y-switch-access', settings.switchAccess);
}

export function clampOverlayPercent(value: number): number {
  if (!Number.isFinite(value)) return 50;
  return Math.max(4, Math.min(96, Math.round(value * 10) / 10));
}
