export type UtteranceControl =
  | { kind: 'stop' }
  | { kind: 'redirect'; instruction: string }
  | { kind: 'none' };

export type CommandIntent =
  | { kind: 'stop'; releaseMic: boolean }
  | { kind: 'redirect'; instruction: string }
  | { kind: 'speed'; delta: 'slower' | 'faster' }
  | { kind: 'navigate'; path: string; label: string }
  | { kind: 'look'; look: 'orb' | 'humanoid' }
  | { kind: 'clear' }
  | { kind: 'new_chat' }
  | { kind: 'research'; query: string }
  | { kind: 'query'; text: string };

/** Separate emergency steering phrases from ordinary task text before AI inference. */
export function parseUtteranceControl(value: string): UtteranceControl {
  const text = value.trim();
  if (
    /^(?:ultron[, ]+)?(?:stop|wait|hold on|cancel|pause|enough|shut up|quiet|stop what you(?:'re| are) doing|let me do it|don't click|do not click|ruko|bas|chup|niruthu|pothum|podhum|vendam|venam|illa[, ]+adha\s+panna\s+vendam|adha\s+panna\s+vendam|stop pannu|wait pannu|pause pannu|naan pathukuren|naan paathukuren|நிறுத்து|போதும்|வேண்டாம்|காத்திரு)[.!\s]*$/i.test(
      text,
    )
  ) {
    return { kind: 'stop' };
  }
  const redirect = text.match(
    /^(?:ultron[, ]+)?(?:change direction|instead of that|maathi sei|vera pannu)(?:[,;:]|\s)+(.*)$/i,
  );
  if (redirect?.[1]?.trim()) return { kind: 'redirect', instruction: redirect[1].trim() };
  return { kind: 'none' };
}

const HARD_STOP_RE =
  /^(?:ultron[, ]+)?(?:stop listening|mic off|mic off pannu|turn off (?:the )?mic(?:rophone)?|mute mic|standby|go to sleep|let me do it|don't click|do not click|stop\.?\s*i want to do this myself|naan pathukuren|நான் பார்த்துக்கிறேன்)[.!\s]*$/i;

const NAV_PATTERNS: Array<{ re: RegExp; path: string; label: string }> = [
  { re: /^(?:\/companion|(?:ultron[, ]+)?(?:open|go to|switch to|start)\s+(?:desktop\s+)?(?:companion|skydive(?:\s+mode)?))[.!\s]*$/i, path: '/companion', label: 'Desktop Companion' },
  { re: /^(?:\/voice|(?:ultron[, ]+)?(?:open|go to|switch to|start)\s+(?:voice mode|ultron hud|ultron voice|sentinel))[.!\s]*$/i, path: '/ultron', label: 'Voice Mode' },
  { re: /^(?:\/chat|(?:ultron[, ]+)?(?:open|go to|switch to)\s+(?:chat|home))[.!\s]*$/i, path: '/', label: 'Chat' },
  { re: /^(?:\/dashboard|(?:ultron[, ]+)?(?:open|go to|show)\s+(?:the\s+)?dashboard)[.!\s]*$/i, path: '/dashboard', label: 'Dashboard' },
  { re: /^(?:\/agents|(?:ultron[, ]+)?(?:open|go to|show)\s+(?:the\s+)?agents)[.!\s]*$/i, path: '/agents', label: 'Agents' },
  { re: /^(?:\/(?:data-)?sources|(?:ultron[, ]+)?(?:open|go to|show)\s+(?:the\s+)?data sources)[.!\s]*$/i, path: '/data-sources', label: 'Data Sources' },
  { re: /^(?:\/logs|(?:ultron[, ]+)?(?:open|go to|show)\s+(?:the\s+)?logs)[.!\s]*$/i, path: '/logs', label: 'Logs' },
  { re: /^(?:\/settings|(?:ultron[, ]+)?(?:open|go to|show)\s+(?:the\s+)?settings)[.!\s]*$/i, path: '/settings', label: 'Settings' },
];

/**
 * Unified command intent parser shared across all entry points:
 * Voice HUD speech, Voice HUD text bar, Companion voice/text, Chat voice dictation, and Chat text input.
 */
export function parseCommandIntent(raw: string): CommandIntent {
  const text = raw.trim();
  if (!text) return { kind: 'query', text: '' };

  if (HARD_STOP_RE.test(text)) {
    return { kind: 'stop', releaseMic: true };
  }

  const control = parseUtteranceControl(text);
  if (control.kind === 'stop') {
    return { kind: 'stop', releaseMic: false };
  }
  if (control.kind === 'redirect') {
    return { kind: 'redirect', instruction: control.instruction };
  }

  // Slash stop
  if (/^\/stop[.!\s]*$/i.test(text)) {
    return { kind: 'stop', releaseMic: false };
  }

  // Natural redirect aliases ("actually, ...", "instead, ...", "illa, ...")
  const altRedirect = text.match(/^(?:ultron[, ]+)?(?:actually|instead|illa)[,:;]\s+(.+)$/i);
  if (altRedirect?.[1]?.trim()) {
    return { kind: 'redirect', instruction: altRedirect[1].trim() };
  }

  // Sentinel / Orb visual look switching
  if (/^(?:\/sentinel|(?:ultron[, ]+)?(?:switch to|enable|activate|show)\s+(?:humanoid|sentinel)(?:\s+mode)?)[.!\s]*$/i.test(text)) {
    return { kind: 'look', look: 'humanoid' };
  }
  if (/^(?:\/orb|(?:ultron[, ]+)?(?:switch to|show)\s+(?:the\s+)?orb(?:\s+mode)?)[.!\s]*$/i.test(text)) {
    return { kind: 'look', look: 'orb' };
  }

  // Transcript / chat management
  if (/^(?:\/clear|(?:ultron[, ]+)?clear (?:the )?(?:transcript|history|conversation))[.!\s]*$/i.test(text)) {
    return { kind: 'clear' };
  }
  if (/^(?:\/new|(?:ultron[, ]+)?(?:start a )?new chat)[.!\s]*$/i.test(text)) {
    return { kind: 'new_chat' };
  }

  // Natural speaking-pace controls (EN / Tamil / Tanglish)
  if (
    /^(?:ultron[, ]+)?(?:(?:konjam\s+)?slow(?:\s*ah|\s*ly|\s+down)?\s+(?:pesu|pesunga|speak|talk)|speak\s+slower|talk\s+slower|slow\s+down|மெதுவா(?:க)?\s*பேசு(?:ங்க)?)[.!\s]*$/i.test(
      text,
    )
  ) {
    return { kind: 'speed', delta: 'slower' };
  }
  if (
    /^(?:ultron[, ]+)?(?:(?:konjam\s+)?fast(?:\s*ah|\s*ly)?\s+(?:pesu|pesunga|speak|talk)|speak\s+faster|talk\s+faster|speed\s+up|வேகமா(?:க)?\s*பேசு(?:ங்க)?)[.!\s]*$/i.test(
      text,
    )
  ) {
    return { kind: 'speed', delta: 'faster' };
  }

  // Deep research command
  const researchMatch = text.match(/^(?:\/research|(?:ultron[, ]+)?deep research(?:\s+on)?)\s+(.+)$/i);
  if (researchMatch?.[1]?.trim()) {
    return { kind: 'research', query: researchMatch[1].trim() };
  }

  // Route navigation commands
  for (const nav of NAV_PATTERNS) {
    if (nav.re.test(text)) {
      return { kind: 'navigate', path: nav.path, label: nav.label };
    }
  }

  return { kind: 'query', text };
}
