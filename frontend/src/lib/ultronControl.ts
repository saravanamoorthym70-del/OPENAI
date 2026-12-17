export type UtteranceControl =
  | { kind: 'stop' }
  | { kind: 'redirect'; instruction: string }
  | { kind: 'none' };

/** Separate emergency steering phrases from ordinary task text before AI inference. */
export function parseUtteranceControl(value: string): UtteranceControl {
  const text = value.trim();
  if (/^(?:ultron[, ]+)?(?:stop|wait|hold on|cancel|pause|enough|shut up|quiet|let me do it|don't click|do not click|ruko|bas|chup)[.!\s]*$/i.test(text)) {
    return { kind: 'stop' };
  }
  const redirect = text.match(/^(?:ultron[, ]+)?change direction(?:[,;:]|\s)+(.*)$/i);
  if (redirect?.[1]?.trim()) return { kind: 'redirect', instruction: redirect[1].trim() };
  return { kind: 'none' };
}
