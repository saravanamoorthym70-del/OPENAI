import { isTauri } from './api';

export const SKYDIVE_COMPACT_SIZE = { width: 420, height: 180 } as const;
export const SKYDIVE_EXPANDED_SIZE = { width: 420, height: 640 } as const;

export function isSkydiveStandaloneUrl(): boolean {
  if (typeof window === 'undefined') return false;
  const params = new URLSearchParams(window.location.search);
  return params.get('mode') === 'skydive';
}

/**
 * Dynamically synchronizes Tauri v2 window state (`alwaysOnTop`, `size`, `show`/`hide`)
 * when running in the native Tauri shell, or gracefully resizes a standalone Chrome `--app`
 * floating popup window when launched via `scripts/skydive-overlay.sh`.
 */
export async function syncSkydiveWindow(opts: {
  active: boolean;
  expanded: boolean;
  standaloneWindow?: boolean;
}): Promise<void> {
  const targetSize = opts.expanded ? SKYDIVE_EXPANDED_SIZE : SKYDIVE_COMPACT_SIZE;

  if (isTauri()) {
    try {
      const [{ getCurrentWindow, Window }, { LogicalSize }] = await Promise.all([
        import('@tauri-apps/api/window'),
        import('@tauri-apps/api/dpi'),
      ]);
      const current = getCurrentWindow();
      const label = current.label;
      const dedicatedSkydive =
        label === 'skydive' ? current : await Window.getByLabel('skydive');

      if (dedicatedSkydive) {
        if (opts.active) {
          await dedicatedSkydive.setAlwaysOnTop(true);
          await dedicatedSkydive.setSize(new LogicalSize(targetSize.width, targetSize.height));
          await dedicatedSkydive.show();
          await dedicatedSkydive.setFocus();
        } else {
          await dedicatedSkydive.setAlwaysOnTop(false);
          await dedicatedSkydive.hide();
        }
        return;
      }

      // Single-window Tauri fallback: float the active window while Skydive is active
      if (opts.active) {
        await current.setAlwaysOnTop(true);
        await current.setSize(new LogicalSize(targetSize.width, targetSize.height));
        await current.show();
        await current.setFocus();
      } else {
        await current.setAlwaysOnTop(false);
        await current.setSize(new LogicalSize(1280, 800));
      }
      return;
    } catch {
      // Fall through cleanly if Tauri window API is unavailable
    }
  }

  // Chrome --app standalone popup window fallback (`?mode=skydive`)
  if (opts.standaloneWindow && typeof window !== 'undefined' && typeof window.resizeTo === 'function') {
    try {
      const chromeHeight = opts.expanded ? SKYDIVE_EXPANDED_SIZE.height : 220;
      window.resizeTo(targetSize.width, chromeHeight);
    } catch {
      // Ignored in regular browser tabs where window.resizeTo is disallowed
    }
  }
}

export async function startSkydiveWindowDrag(): Promise<void> {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().startDragging();
  } catch {
    // Ignore when dragging inside standard browser viewport
  }
}

/**
 * Registers an OS-level global shortcut (Ctrl+Shift+U / Super+Space fallback) inside Tauri v2.
 * Returns an unregister cleanup function. No-op in standard browser mode.
 */
export async function registerTauriSkydiveShortcut(
  onTrigger: () => void,
  shortcut = 'CommandOrControl+Shift+U',
): Promise<() => void> {
  if (!isTauri()) return () => {};
  try {
    const { register, unregister } = await import('@tauri-apps/plugin-global-shortcut');
    await register(shortcut, (event) => {
      if (event.state === 'Pressed') {
        onTrigger();
      }
    });
    return () => {
      void unregister(shortcut).catch(() => {});
    };
  } catch {
    return () => {};
  }
}
