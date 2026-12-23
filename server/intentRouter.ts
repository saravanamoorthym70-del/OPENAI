import {
  parseDesktopVoiceCommand,
  parseVoiceApprovalDecision,
  type ParsedDesktopVoiceCommand,
} from "./voiceCommandRouter.ts";

export type CanonicalIntent =
  | "NORMAL_CONVERSATION"
  | "DESKTOP_ACTION"
  | "SCREEN_UNDERSTANDING"
  | "WEB_RESEARCH"
  | "DEVELOPER_TASK"
  | "MULTI_STEP_TASK"
  | "CLARIFICATION_REQUIRED";

export type RouteIntent =
  | "conversation"
  | "desktop_action"
  | "screen_understanding"
  | "web_research"
  | "developer_task"
  | "mixed_task"
  | "ambiguous";

export const INTENT_TO_CANONICAL: Record<RouteIntent, CanonicalIntent> = {
  conversation: "NORMAL_CONVERSATION",
  desktop_action: "DESKTOP_ACTION",
  screen_understanding: "SCREEN_UNDERSTANDING",
  web_research: "WEB_RESEARCH",
  developer_task: "DEVELOPER_TASK",
  mixed_task: "MULTI_STEP_TASK",
  ambiguous: "CLARIFICATION_REQUIRED",
};

export type DetectedLanguage = "en-IN" | "ta-IN" | "ta-Latn";

export interface MixedPlanStep {
  id: string;
  kind: "desktop" | "screen" | "ai" | "research" | "developer";
  description: string;
  desktopCommand?: ParsedDesktopVoiceCommand;
  requiresConfirmation?: boolean;
}

export interface IntentClassification {
  intent: RouteIntent;
  category: CanonicalIntent;
  confidence: number;
  reason: string;
  language: DetectedLanguage;
  desktopCommand?: ParsedDesktopVoiceCommand;
  screenPrompt?: string;
  researchQuery?: string;
  developerAction?: string;
  clarificationPrompt?: string;
  planSteps?: MixedPlanStep[];
}

function makeClassification(
  base: Omit<IntentClassification, "category">,
): IntentClassification {
  return {
    ...base,
    category: INTENT_TO_CANONICAL[base.intent],
  };
}

export function detectLanguage(
  rawInput: string,
  previousLanguage?: DetectedLanguage,
): DetectedLanguage {
  const text = rawInput.trim();
  if (!text) return previousLanguage ?? "en-IN";
  if (/[\u0b80-\u0bff]/.test(text)) {
    return "ta-IN";
  }
  const lower = text.toLowerCase();
  // High-confidence Tanglish tokens (avoid false positives on English "la" / "ah").
  const strongTanglishMatches = lower.match(
    /\b(enna|irukku|irukka|irukanga|pannu|pannunga|panna|panren|panniten|sollunga|sollu|thira|inga|inge|nadakkuthu|nadakuthu|athigam|kammi|kurai|konjam|vanakkam|epdi|eppadi|naan|nee|avan|adhu|adha|idhu|idha|indha|andha|paaru|paarunga|vendam|venam|venum|thedu|thedunga|paru|pesu|pesunga|mella|seri|sari|aamam|aama|illa|illai|thaan|kooda|romba|mudiyuma|evlo|enga|eppo|podu|podunga|maathu|moodu)\b/gi,
  );
  if (strongTanglishMatches && strongTanglishMatches.length >= 1) {
    return "ta-Latn";
  }
  // Weak suffix particles only count when paired with a conversational Tamil context.
  if (
    /\b(?:screen|chrome|youtube|window|file|mouse|settings|brightness|volume)\s*[- ]?(?:la|ku|oda)\b/i.test(lower)
  ) {
    return "ta-Latn";
  }
  // Keep previous Tamil/Tanglish language on very short neutral acknowledgements/tech terms.
  if (
    previousLanguage &&
    previousLanguage !== "en-IN" &&
    text.split(/\s+/).length <= 2 &&
    /^(?:ok|okay|yes|no|sure|done|next|stop|wait|chrome|firefox|youtube|terminal|git)$/i.test(lower)
  ) {
    return previousLanguage;
  }
  return "en-IN";
}

function isScreenUnderstandingQuery(text: string, lower: string): boolean {
  // Tamil script screen queries
  if (
    /ஸ்கிரீன்.*(என்ன|படி|பிழை|காட்டு|விளக்கு|சொல்லு)/.test(text) ||
    /திரையில்.*(என்ன|படி|பிழை|காட்டு|விளக்கு|சொல்லு)/.test(text) ||
    /பிழை.*(படி|காட்டு|விளக்கு)/.test(text) ||
    /^(?:இது\s+என்ன(?:\s+பிழை)?|இதை\s+(?:சரி\s*(?:செய்|பண்ணு)|விளக்கு|படி|பார்))/.test(text)
  ) {
    return true;
  }

  // Tanglish screen queries
  if (
    /\bscreen[\s-]*la\s+(?:enna|ennavo|ethavadhu|error|text|irukku)\b/i.test(lower) ||
    /\b(?:screen|window)\s+(?:paaru|paarunga|padi|padinga|sollu|sollunga|explain\s+pannu|read\s+pannu)\b/i.test(lower) ||
    /\b(?:idhu\s+enna(?:\s+error)?|idha\s+(?:paaru|paarunga|fix\s+pannu|explain\s+pannu|sollu|padi))\b/i.test(lower)
  ) {
    return true;
  }

  // English screen & deictic error queries
  return (
    /\bwhat(?:'s|\s+is|\s+are)?\s+(?:currently\s+)?(?:on|shown\s+on|visible\s+on|displayed\s+on)\s+(?:my\s+|the\s+)?(?:screen|display|desktop|window)\b/i.test(lower) ||
    /\b(?:what(?:'s|\s+is)\s+this\s+error|explain\s+this\s+error|fix\s+this(?:\s+error)?|what(?:'s|\s+is)\s+wrong\s+(?:here|on\s+(?:my\s+|the\s+)?screen))\b/i.test(lower) ||
    /\b(?:read|describe|explain|summarize|analyze|analyse|inspect|check|look\s+at|show\s+me)\s+(?:the\s+|my\s+|this\s+|current\s+)?(?:errors?\s+on\s+(?:my\s+|the\s+)?)?(?:screen|display|desktop|window|page)\b/i.test(lower) ||
    /\b(?:read|list|explain|find|fix)\s+(?:the\s+|any\s+)?errors?\s+(?:on|in)\s+(?:my\s+|the\s+|this\s+)?(?:screen|window|terminal|editor|ide)\b/i.test(lower) ||
    /\bwhat\s+(?:errors?|messages?|dialogs?|apps?|windows?)\s+(?:are|is)\s+(?:on|visible\s+on|open\s+on)\s+(?:my\s+|the\s+)?(?:screen|desktop)\b/i.test(lower) ||
    /\bcan\s+you\s+see\s+(?:my\s+)?screen\b/i.test(lower)
  );
}

export interface AutonomousScreenContextMatch {
  triggered: boolean;
  reason: string;
  isActionableClick: boolean;
  language: DetectedLanguage;
}

/**
 * Detects whether a user utterance refers to visible screen context, deictic
 * errors ("what's this error", "fix this", "idhu enna"), or generic clicks on
 * screen elements ("click the button") that benefit from fresh screen grounding.
 */
export function detectAutonomousScreenContext(rawInput: string): AutonomousScreenContextMatch {
  const text = rawInput.trim().replace(/[.?!]+$/, "").trim();
  const lower = text.toLowerCase();
  const language = detectLanguage(rawInput);

  if (!text) {
    return { triggered: false, reason: "empty", isActionableClick: false, language };
  }

  if (isScreenUnderstandingQuery(text, lower)) {
    return {
      triggered: true,
      reason: "screen_or_deictic_error_query",
      isActionableClick: false,
      language,
    };
  }

  if (/^(?:please\s+)?(?:click|tap|press|double[\s-]?click|right[\s-]?click)\s+(?:the\s+|this\s+|that\s+)?(?:button|link|icon|menu|tab|item|box|error|one)\b/i.test(lower)) {
    return {
      triggered: true,
      reason: "deictic_click_target",
      isActionableClick: true,
      language,
    };
  }

  return { triggered: false, reason: "none", isActionableClick: false, language };
}

function isWebResearchQuery(text: string, lower: string): boolean {
  // Tamil script web search/news queries
  if (
    /(இணையத்தில்|கூகுளில்|செய்தி|சமீபத்திய|இன்று).*?(தேடு|என்ன|சொல்லு)/.test(text) ||
    /(தேடு|தேடவும்)\s*$/u.test(text)
  ) {
    return true;
  }

  // Tanglish web research queries
  if (
    /\b(?:web|google|internet)\s*la\s+(?:search\s+pannu|thedu|thedunga|check\s+pannu|paaru)\b/i.test(lower) ||
    /\b(?:latest|recent|today)\s+(?:news|update|price|score|release)\s+(?:enna|sollu|sollunga)\b/i.test(lower)
  ) {
    return true;
  }

  // English web research, docs lookup, external repo analysis, and technical comparison queries
  return (
    /\b(?:search\s+(?:the\s+)?web|web\s+search|look\s+up\s+online|search\s+online|google\s+(?:for|about)|deep\s+research|research\s+(?:online|the\s+latest|recent))\b/i.test(lower) ||
    /\b(?:latest|current|recent|today'?s|breaking|live)\s+(?:news|updates?|prices?|stock\s+price|weather|release|version|scores?|events?|headlines?|benchmarks?|docs|documentation)\b/i.test(lower) ||
    /\b(?:who\s+won|what\s+is\s+the\s+current\s+(?:price|weather|version|ceo|president|score)|what\s+happened\s+(?:today|yesterday|this\s+week))\b/i.test(lower) ||
    /\b(?:find|fetch|cite|look\s+up|check)\s+(?:the\s+)?(?:sources|documentation|official\s+docs|docs|api\s+reference|recent\s+articles?)\s+(?:for|on|about|of)\b/i.test(lower) ||
    /\bcompare\s+.{2,50}\s+(?:vs\.?|versus|and|with)\s+.{2,50}/i.test(lower) ||
    (!/^(?:please\s+)?(?:open|launch|start|close|focus|switch\s+to)\s+/i.test(lower) &&
      /\b[a-z0-9][a-z0-9.+_-]{1,28}\s+(?:vs\.?|versus)\s+(?!code\b)[a-z0-9][a-z0-9.+_-]{1,28}\b/i.test(lower)) ||
    /\b(?:analyze|analyse|review|summarize)\s+(?:the\s+)?(?:github\s+)?(?:repo(?:sitory)?\s+)?https?:\/\/github\.com\/[^\s]+/i.test(lower)
  );
}

function isDeveloperTaskQuery(text: string, lower: string): string | null {
  // Avoid hijacking pure conceptual questions ("explain machine learning", "why does asyncio raise...")
  if (/^(?:what\s+is|why\s+does|how\s+does|explain|define|compare)\s+/i.test(lower) && !/\b(?:repo|repository|codebase|workspace|project\s+architecture|git\s+status|git\s+diff|server\.ts|\.tsx?|\.py|npm\s+run|build\s+error|lint|test\s+suite)\b/i.test(lower)) {
    return null;
  }

  if (/\b(?:git\s+status|git\s+diff|git\s+log|branch\s+status)\b/i.test(lower)) {
    return "git_status";
  }
  if (/\b(?:run|execute|check)\s+(?:the\s+)?(?:lint|linter|typecheck|type\s+check|tsc)\b/i.test(lower)) {
    return "run_lint";
  }
  if (/\b(?:run|execute|check)\s+(?:the\s+)?(?:tests?|unit\s+tests?|test\s+suite|pytest|vitest)\b/i.test(lower)) {
    return "run_tests";
  }
  if (/\b(?:run|check|verify)\s+(?:the\s+)?(?:build|npm\s+run\s+build|compile)\b/i.test(lower)) {
    return "run_build";
  }
  if (/\b(?:inspect|read|open|review|analyze|analyse|audit|scan|list)\s+(?:the\s+|my\s+|this\s+)?(?:project|repo|repository|codebase|project\s+files|workspace|source\s+code|server\.ts|[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|rs|toml|json|md|sh))\b/i.test(lower)) {
    return "inspect_repo";
  }
  if (/\b(?:explain|describe|show)\s+(?:the\s+|this\s+|my\s+)?(?:project|repo|repository|codebase)\s+architecture\b/i.test(lower)) {
    return "inspect_repo";
  }
  if (/\b(?:check|scan|audit|find)\s+(?:for\s+)?(?:security\s+)?vulnerabilit(?:y|ies)\b/i.test(lower)) {
    return "security_scan";
  }
  if (/\b(?:write|generate|create|add)\s+(?:unit\s+)?tests?\s+(?:for|to)\b/i.test(lower)) {
    return "write_tests";
  }
  if (/\b(?:build|create|implement|add)\s+(?:a\s+)?(?:rest\s+api|api\s+endpoint|feature)\b/i.test(lower)) {
    return "code_edit";
  }
  if (/\b(?:find\s+and\s+fix\s+(?:the\s+)?bug|patch|refactor|edit\s+file|update\s+file|fix\s+(?:the\s+)?(?:bug|error|code)\s+in\s+(?:the\s+|my\s+)?(?:repo|project|codebase|[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|rs)))\b/i.test(lower)) {
    return "code_edit";
  }
  if (/project[\s-]*ல.*(?:error|பிழை|fix|சரி)/i.test(text) || /(?:errors?|பிழைகள்?)\s+(?:fix\s+பண்ணு|சரி\s*(?:செய்|பண்ணு))/i.test(text)) {
    return "code_edit";
  }
  if (/(?:code|கோட்|module|மாடியூல்)[\s-]*க்கு.*(?:test|டெஸ்ட்).*(?:எழுது|write)/i.test(text)) {
    return "write_tests";
  }
  if (/கோட்|ரெப்போ|பில்ட்|டெஸ்ட்/.test(text) && /(சரிபார்|இயக்கு|பார்|படி|பிழை|எழுது)/.test(text)) {
    return "inspect_repo";
  }
  if (/\b(?:repo|project|codebase|build|test|lint)\s+(?:check\s+pannu|run\s+pannu|paaru|paarunga|status\s+sollu|fix\s+pannu|analyze\s+pannu)\b/i.test(lower)) {
    return "inspect_repo";
  }
  return null;
}

function isOrdinaryGreetingOrChat(text: string, lower: string): boolean {
  // Tamil greetings / small talk
  if (/^(வணக்கம்|ஹலோ|ஹாய்|எப்படி இருக்க|என்ன நடக்குது|நன்றி)/.test(text)) {
    return true;
  }

  // Tanglish greetings / small talk
  if (/^(vanakkam|eppadi\s+irukk|epdi\s+irukk|enna\s+nadakk?uthu|nandri|seri|ok\s+da)\b/i.test(lower)) {
    return true;
  }

  // English greetings / small talk / general conversation
  if (
    /^(?:hi|hello|hey|yo|hiya|greetings|good\s+(?:morning|afternoon|evening|night)|howdy|thanks|thank\s+you|who\s+are\s+you|what\s+can\s+you\s+do|yes|no|okay|ok|cool|great|nice)\b/i.test(lower)
  ) {
    return true;
  }

  // Direct questions about status/conversation/general topics
  if (
    /^(?:how\s+are\s+you|how(?:'s|\s+is)\s+it\s+going|what(?:'s|\s+is)\s+happening|what(?:'s|\s+is)\s+up|what(?:'s|\s+is)\s+going\s+on|explain\b|why\b|how\s+do\b|how\s+does\b|how\s+can\b|help\s+me\s+(?:debug|understand|write|learn|fix\s+my\s+(?:python|code|script|app|bug|error))|tell\s+me\s+(?:about|a\s+joke|why|how)|define\b|compare\b|summarize\b|write\s+(?:a|an|me)\b|debug\b)/i.test(lower)
  ) {
    return true;
  }

  return false;
}

function matchAmbiguousCommand(
  text: string,
  lower: string,
  language: DetectedLanguage,
): IntentClassification | null {
  const shortBare = /^(?:start|stop\s+it|do\s+it|do\s+that|run\s+it|click\s+it|click\s+that|open\s+it|open\s+that|fix\s+it|fix\s+that|change\s+it|change\s+that|move\s+it|delete\s+it|send\s+it|press\s+it|check\s+it|close\s+it|launch\s+it|go)$/i.test(
    lower,
  );
  if (shortBare) {
    const promptByLang: Record<DetectedLanguage, string> = {
      "ta-IN": `"${text}" என்பதில் என்ன செய்ய வேண்டும் என்று தெளிவாகச் சொல்லுங்கள். எடுத்துக்காட்டு: "பயர்பாக்ஸ் திற" அல்லது "மவுஸை நடுவில் நகர்த்து".`,
      "ta-Latn": `"${text}" nu sonninga, aana enna action / target nu clear-aa illa. Example: "Firefox open pannu" illana "Mouse ah center ku move pannu".`,
      "en-IN": `I heard "${text}", but I need to know which app, element, or action you mean. For example, say "Open Firefox", "Click the Submit button", or ask me a question.`,
    };
    return makeClassification({
      intent: "ambiguous",
      confidence: 0.45,
      reason: `Referential or incomplete command "${text}" is missing a concrete target.`,
      language,
      clarificationPrompt: promptByLang[language],
    });
  }

  // Generic "click the button" without naming which button
  if (/^(?:please\s+)?click\s+(?:the\s+)?(?:button|link|icon|menu|tab|item|box)$/i.test(lower)) {
    const promptByLang: Record<DetectedLanguage, string> = {
      "ta-IN": "எந்த பட்டனை கிளிக் செய்ய வேண்டும்? அதன் பெயரைச் சொல்லுங்கள்.",
      "ta-Latn": "Endha button click pannanum? Button label sollunga.",
      "en-IN": "Which button would you like me to click? Tell me its label, or share the screen first so I can identify visible controls.",
    };
    return makeClassification({
      intent: "ambiguous",
      confidence: 0.55,
      reason: "Target control label is too generic to click safely.",
      language,
      clarificationPrompt: promptByLang[language],
    });
  }

  return null;
}

function matchMixedTask(
  text: string,
  lower: string,
  language: DetectedLanguage,
): IntentClassification | null {
  // Pattern 1: "Open Firefox and search for Python tutorials" (or any browser + search)
  const browserSearchMatch = text.match(
    /^(?:please\s+)?(?:open|launch)\s+(?:the\s+)?(?:web\s+)?(browser|firefox|chrome|google\s+chrome|chromium)\s+and\s+search(?:\s+for)?\s+["']?(.+?)["']?$/i,
  );
  if (browserSearchMatch?.[1] && browserSearchMatch?.[2]) {
    const parsed = parseDesktopVoiceCommand(text);
    const query = browserSearchMatch[2].trim();
    const browserName = browserSearchMatch[1].trim();
    if (parsed) {
      const steps: MixedPlanStep[] = (parsed.steps ?? [parsed]).map((s, idx) => ({
        id: `step_${idx + 1}`,
        kind: "desktop",
        description: s.intentSummary,
        desktopCommand: {
          tool: s.tool,
          args: s.args,
          intentSummary: s.intentSummary,
          requiresConfirmation: s.requiresConfirmation,
          validationError: s.validationError,
        },
        requiresConfirmation: s.requiresConfirmation,
      }));
      return makeClassification({
        intent: "mixed_task",
        confidence: 0.93,
        reason: `Compound workflow: open ${browserName} and search for "${query}".`,
        language,
        desktopCommand: parsed,
        planSteps: steps,
      });
    }
  }

  // Pattern 2: "Open VS Code, open my project, and explain the error"
  const openAndExplainMatch = text.match(
    /^(?:please\s+)?(?:open|launch)\s+([^,]+?)(?:,\s*|\s+and\s+)(.+?)\s+(?:and|then)\s+(explain|summarize|read|debug|tell\s+me|analyze|analyse)\s+(.+)$/i,
  );
  if (openAndExplainMatch) {
    const appPart = openAndExplainMatch[1].trim();
    const middlePart = openAndExplainMatch[2].trim();
    const aiVerb = openAndExplainMatch[3].trim();
    const aiTarget = openAndExplainMatch[4].trim();
    const openCmd = parseDesktopVoiceCommand(`open ${appPart}`);
    const steps: MixedPlanStep[] = [
      {
        id: "step_1",
        kind: "desktop",
        description: openCmd ? openCmd.intentSummary : `Open ${appPart}`,
        desktopCommand: openCmd ?? undefined,
        requiresConfirmation: openCmd?.requiresConfirmation ?? false,
      },
      {
        id: "step_2",
        kind: "desktop",
        description: `Perform next step: ${middlePart}`,
        desktopCommand: parseDesktopVoiceCommand(middlePart) ?? undefined,
        requiresConfirmation: true,
      },
      {
        id: "step_3",
        kind: "screen",
        description: "Capture authorized screen context or read visible text/OCR.",
      },
      {
        id: "step_4",
        kind: "ai",
        description: `${aiVerb} ${aiTarget}`,
      },
    ];
    return makeClassification({
      intent: "mixed_task",
      confidence: 0.9,
      reason: "Multi-step desktop + screen + AI reasoning task.",
      language,
      screenPrompt: `${aiVerb} ${aiTarget}`,
      planSteps: steps,
    });
  }

  // Pattern 3: "Read the current screen and tell me what I should do next"
  const screenAndAdviceMatch = lower.match(
    /\b(?:read|check|look\s+at|inspect|analyze|analyse|scan)\s+(?:the\s+|my\s+)?(?:current\s+)?(?:screen|window|display|desktop)\s+and\s+(.+)$/i,
  );
  if (screenAndAdviceMatch?.[1]) {
    const followUp = screenAndAdviceMatch[1].trim();
    return makeClassification({
      intent: "mixed_task",
      confidence: 0.91,
      reason: "Screen inspection combined with AI reasoning and next-step guidance.",
      language,
      screenPrompt: text,
      planSteps: [
        {
          id: "step_1",
          kind: "screen",
          description: "Inspect authorized screen frame, OCR text, or AT-SPI accessibility tree.",
        },
        {
          id: "step_2",
          kind: "ai",
          description: `Analyze visible context and ${followUp}`,
        },
      ],
    });
  }

  // Pattern 4: "Research <topic> and save/summarize..."
  const researchAndSummarizeMatch = text.match(
    /^(?:please\s+)?research\s+(.+?)\s+(?:and|then)\s+(save|remember|summarize|explain|write\s+a\s+summary)\b(.*)$/i,
  );
  if (researchAndSummarizeMatch?.[1] && researchAndSummarizeMatch?.[2]) {
    return makeClassification({
      intent: "mixed_task",
      confidence: 0.89,
      reason: "Multi-step web research combined with synthesis/storage.",
      language,
      researchQuery: researchAndSummarizeMatch[1].trim(),
      planSteps: [
        {
          id: "step_1",
          kind: "research",
          description: `Search grounded web sources for: ${researchAndSummarizeMatch[1].trim()}`,
        },
        {
          id: "step_2",
          kind: "ai",
          description: `${researchAndSummarizeMatch[2].trim()}${researchAndSummarizeMatch[3] || ""}`.trim(),
        },
      ],
    });
  }

  // Pattern 5: Generic "open <app> and <action>"
  const openAndDoMatch = text.match(/^(?:please\s+)?(?:open|launch)\s+([a-zA-Z0-9 ._-]{2,32})\s+and\s+(.+)$/i);
  if (openAndDoMatch?.[1] && openAndDoMatch?.[2]) {
    const openPart = openAndDoMatch[1].trim();
    const restPart = openAndDoMatch[2].trim();
    if (
      /^youtube(?:\s+(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|mozilla\s+firefox|brave|edge|browser))?$/i.test(openPart) &&
      /^(?:play|stream|put\s+on|search|find|look\s+up)\b/i.test(restPart)
    ) {
      return null;
    }
    const openCmd = parseDesktopVoiceCommand(`open ${openPart}`);
    const restCmd = parseDesktopVoiceCommand(restPart);
    if (openCmd && restCmd) {
      return makeClassification({
        intent: "mixed_task",
        confidence: 0.88,
        reason: `Two-step desktop workflow: ${openCmd.intentSummary} then ${restCmd.intentSummary}.`,
        language,
        desktopCommand: {
          tool: openCmd.tool,
          args: openCmd.args,
          intentSummary: `${openCmd.intentSummary} and ${restCmd.intentSummary}`,
          requiresConfirmation: openCmd.requiresConfirmation || restCmd.requiresConfirmation,
          steps: [openCmd, restCmd],
        },
        planSteps: [
          {
            id: "step_1",
            kind: "desktop",
            description: openCmd.intentSummary,
            desktopCommand: openCmd,
            requiresConfirmation: openCmd.requiresConfirmation,
          },
          {
            id: "step_2",
            kind: "desktop",
            description: restCmd.intentSummary,
            desktopCommand: restCmd,
            requiresConfirmation: restCmd.requiresConfirmation,
          },
        ],
      });
    }
    if (openCmd && /\b(explain|read|summarize|debug|tell\s+me|what|check\s+for\s+error)\b/i.test(restPart)) {
      return makeClassification({
        intent: "mixed_task",
        confidence: 0.86,
        reason: "Desktop launch paired with AI explanation/inspection.",
        language,
        screenPrompt: restPart,
        planSteps: [
          {
            id: "step_1",
            kind: "desktop",
            description: openCmd.intentSummary,
            desktopCommand: openCmd,
            requiresConfirmation: openCmd.requiresConfirmation,
          },
          {
            id: "step_2",
            kind: "ai",
            description: restPart,
          },
        ],
      });
    }
  }

  // Pattern 5b: "Prepare my workspace and open VS Code"
  if (/\bprepare\s+(?:my\s+)?workspace\b/i.test(lower) && /\bopen\s+(?:vs\s*code|vscode|terminal|editor|code)\b/i.test(lower)) {
    const openMatch = text.match(/\bopen\s+([a-zA-Z0-9 ._-]+)$/i);
    const appTarget = openMatch?.[1]?.trim() || "VS Code";
    const openCmd = parseDesktopVoiceCommand(`open ${appTarget}`);
    return makeClassification({
      intent: "mixed_task",
      confidence: 0.92,
      reason: `Workspace preparation combined with opening ${appTarget}.`,
      language,
      planSteps: [
        { id: "step_1", kind: "developer", description: "Check repository status and branch" },
        { id: "step_2", kind: "developer", description: "List relevant workspace files" },
        {
          id: "step_3",
          kind: "desktop",
          description: openCmd?.intentSummary || `Open ${appTarget}`,
          desktopCommand: openCmd ?? undefined,
          requiresConfirmation: openCmd?.requiresConfirmation ?? false,
        },
      ],
    });
  }

  // Pattern 6: Cross-app YouTube + VS Code / notes / file creation (do NOT catch pure YouTube play/open in Chrome)
  if (
    /\byoutube\b/i.test(lower) &&
    /\b(?:vs\s*code|vscode|notes?|file)\b/i.test(lower) &&
    !/^(?:please\s+)?(?:open|launch|go\s+to)\s+youtube(?:\s+(?:in|on|using|via)\s+(?:the\s+)?(?:google\s+chrome|chrome|firefox|browser))?\s+and\s+(?:play|stream|search)\b/i.test(lower)
  ) {
    const createNotes = /\b(?:create|write|make|save)\b/i.test(lower);
    return makeClassification({
      intent: "mixed_task",
      confidence: 0.93,
      reason: "Multi-step cross-app YouTube + editor/notes workflow.",
      language,
      planSteps: [
        { id: "step_1", kind: "desktop", description: "Open YouTube search results" },
        { id: "step_2", kind: "screen", description: "Observe YouTube results" },
        { id: "step_3", kind: "desktop", description: "Open VS Code" },
        ...(createNotes
          ? [{ id: "step_4", kind: "desktop" as const, description: "Create notes file", requiresConfirmation: true }]
          : []),
      ],
    });
  }

  // Pattern 7: Tanglish compound workflow ("En project open panni tests run pannu")
  if (/\bproject\s+open\s+panni\b/i.test(lower) && /\btests?\b/i.test(lower)) {
    return makeClassification({
      intent: "mixed_task",
      confidence: 0.91,
      reason: "Tanglish multi-step project inspection and test execution.",
      language,
      planSteps: [
        { id: "step_1", kind: "ai", description: "Inspect project status and workspace files" },
        { id: "step_2", kind: "desktop", description: "Run project tests" },
      ],
    });
  }

  // Pattern 8: Multi-step project/file discovery + test/report/create action
  if (
    (/\b(?:python\s+files|workspace|project|repo(?:sitory)?)\b/i.test(lower) &&
      /\b(?:and|then|,)\s+(?:generate|create|write|run|explain|summarize|check|list)\b/i.test(lower) &&
      /\b(?:tests?|lint|build|report|dependencies|imports?|notes?|memory)\b/i.test(lower)) ||
    /\bcheck\s+(?:system\s+)?(?:stats|memory)\s+(?:and|then)\s+(?:list|check|open|save)\b/i.test(lower)
  ) {
    return makeClassification({
      intent: "mixed_task",
      confidence: 0.89,
      reason: "Multi-step workspace/system workflow suitable for UAE orchestration.",
      language,
      planSteps: [
        { id: "step_1", kind: "ai", description: "Gather workspace or system context" },
        { id: "step_2", kind: "ai", description: "Execute follow-up analysis, test, or output step" },
      ],
    });
  }

  return null;
}

export interface IntentClassificationContext {
  previousAssistantMessage?: string;
  previousUserMessage?: string;
  pendingProposedCommand?: ParsedDesktopVoiceCommand | null;
}

export function isShortConfirmation(rawInput: string): boolean {
  return parseVoiceApprovalDecision(rawInput) === "approve";
}

/**
 * Extracts a concrete desktop command when the assistant's previous message
 * proposed an action (e.g., "Would you like me to open your default browser to YouTube...?").
 */
export function extractProposedActionCommand(
  assistantMessage?: string,
  previousUserMessage?: string,
): ParsedDesktopVoiceCommand | null {
  const assistant = (assistantMessage || "").trim();
  if (!assistant) return null;

  const looksLikeProposal =
    /\b(?:would you like|shall i|should i|do you want me to|want me to|can i|say\s+["']?(?:yes|confirm)["']?|confirm\s+(?:before|if))\b/i.test(
      assistant,
    ) ||
    (/\?/.test(assistant) && /\b(?:open|launch|play|search|click|run|execute|youtube|browser)\b/i.test(assistant));

  if (!looksLikeProposal) return null;

  // 1. If the user's preceding request already maps to a concrete desktop command (e.g. play X on YouTube), reuse it.
  if (previousUserMessage) {
    const fromPrevUser = parseDesktopVoiceCommand(previousUserMessage);
    if (fromPrevUser) return fromPrevUser;
  }

  // 2. Explicit https:// URL in assistant proposal
  const urlMatch = assistant.match(/https:\/\/[^\s"'<>)]+/i);
  if (urlMatch?.[0]) {
    const url = urlMatch[0].replace(/[.,?!]+$/, "");
    return {
      tool: "open_url",
      args: { url, ...(url.includes("youtube.com") ? { service: "youtube" } : {}) },
      intentSummary: `Open ${url}`,
      requiresConfirmation: false,
      riskTier: "auto",
      riskCategory: "navigate",
    };
  }

  // 3. YouTube proposal in assistant text ("open your default browser to YouTube and search for '...'")
  if (/\byoutube\b/i.test(assistant)) {
    const quotedQuery = assistant.match(
      /(?:search(?:\s+for)?|play|find|look\s+up)\s+["']([^"']{2,160})["']/i,
    );
    if (quotedQuery?.[1]) {
      return parseDesktopVoiceCommand(`open youtube and play ${quotedQuery[1]}`);
    }
    return parseDesktopVoiceCommand("open youtube");
  }

  // 4. Browser / named application proposal
  const appProposal = assistant.match(
    /\b(?:open|launch|start)\s+(?:your\s+(?:default\s+)?)?(?:web\s+)?(firefox|chrome|google\s+chrome|chromium|browser|vs\s*code|terminal|calculator|files)\b/i,
  );
  if (appProposal?.[1]) {
    return parseDesktopVoiceCommand(`open ${appProposal[1]}`);
  }

  return null;
}

/**
 * Classifies a natural-language user utterance (English, Tamil, or Tanglish)
 * into one of seven canonical execution paths:
 *   NORMAL_CONVERSATION | DESKTOP_ACTION | SCREEN_UNDERSTANDING |
 *   WEB_RESEARCH | DEVELOPER_TASK | MULTI_STEP_TASK | CLARIFICATION_REQUIRED
 */
export function classifyIntent(
  rawInput: string,
  context?: IntentClassificationContext,
): IntentClassification {
  const text = rawInput.trim().replace(/[.?!]+$/, "").trim();
  const language = detectLanguage(rawInput);

  if (!text) {
    return makeClassification({
      intent: "ambiguous",
      confidence: 0.2,
      reason: "Empty input received.",
      language,
      clarificationPrompt:
        language === "ta-IN"
          ? "என்ன உதவ வேண்டும் என்று சொல்லுங்கள்."
          : language === "ta-Latn"
            ? "Enna help venum nu sollunga."
            : "I did not catch that. Ask a question or give a desktop command.",
    });
  }

  const lower = text.toLowerCase();

  // 0. Short confirmations ("yes", "yeah", "ok", "aamam") when previous turn proposed an action
  if (isShortConfirmation(rawInput)) {
    const proposed =
      context?.pendingProposedCommand ??
      extractProposedActionCommand(context?.previousAssistantMessage, context?.previousUserMessage);
    if (proposed) {
      return makeClassification({
        intent: "desktop_action",
        confidence: 0.95,
        reason: `Confirmed pending proposed action: ${proposed.intentSummary}.`,
        language,
        desktopCommand: proposed,
      });
    }
  }

  // 1. Ambiguous bare/referential commands ("start", "do it", "click it", "click the button")
  const ambiguous = matchAmbiguousCommand(text, lower, language);
  if (ambiguous) {
    return ambiguous;
  }

  // 2. Multi-step / mixed workflows BEFORE single-step matchers
  const mixed = matchMixedTask(text, lower, language);
  if (mixed) {
    return mixed;
  }

  // 2b. Explicit YouTube, website opener, URL, bare play, and site-search commands before web_research or conversation
  if (
    /\b(?:youtube|google|github|amazon|wikipedia|gmail|whatsapp|chatgpt|spotify\s+web|reddit|stackoverflow|linkedin|instagram|facebook|netflix|notion|figma|claude|gemini|perplexity|huggingface|npmjs|pypi)\b/i.test(
      lower,
    ) ||
    /^(?:(?:please|pls|konjam|machan|hey|ok(?:ay)?|hi)\s+)*(?:play|stream|put\s+on|go\s+to|visit|navigate\s+to)\s+/i.test(lower) ||
    /https?:\/\//i.test(lower) ||
    /\.(?:com|org|net|io|dev|ai|app|edu|gov|in|co|me|tv|xyz|info|uk|de|fr|jp|cc|gg|so|tech|cloud|site|online|store|news|wiki)\b/i.test(lower)
  ) {
    const webCmd = parseDesktopVoiceCommand(rawInput);
    if (webCmd && (webCmd.tool === "open_url" || webCmd.tool === "open_application")) {
      return makeClassification({
        intent: "desktop_action",
        confidence: 0.94,
        reason: `Matched desktop action: ${webCmd.intentSummary}.`,
        language,
        desktopCommand: webCmd,
      });
    }
  }

  // 3. Screen understanding ("What is on my screen?", "Screen la enna irukku?", "ஸ்கிரீன்ல என்ன இருக்கு?")
  if (isScreenUnderstandingQuery(text, lower)) {
    return makeClassification({
      intent: "screen_understanding",
      confidence: 0.92,
      reason: "User asked to read, inspect, or explain visible screen content.",
      language,
      screenPrompt: rawInput.trim(),
    });
  }

  // 4. Developer tasks (repo inspection, git status, lint/build/test, safe patch review)
  const devAction = isDeveloperTaskQuery(text, lower);
  if (devAction) {
    return makeClassification({
      intent: "developer_task",
      confidence: 0.91,
      reason: `Matched developer workflow: ${devAction}.`,
      language,
      developerAction: devAction,
    });
  }

  // 5. Web research / live grounded search
  if (isWebResearchQuery(text, lower)) {
    return makeClassification({
      intent: "web_research",
      confidence: 0.9,
      reason: "User asked for live web information, news, or cited research.",
      language,
      researchQuery: rawInput.trim(),
    });
  }

  // 6. Ordinary greetings & general conversation (must NEVER enter desktop error handler)
  if (isOrdinaryGreetingOrChat(text, lower)) {
    return makeClassification({
      intent: "conversation",
      confidence: 0.95,
      reason: "Greeting or conversational/technical question.",
      language,
    });
  }

  // 7. Explicit allowlisted desktop action (EN / Tamil / Tanglish)
  const desktopCommand = parseDesktopVoiceCommand(rawInput);
  if (desktopCommand) {
    return makeClassification({
      intent: "desktop_action",
      confidence: 0.92,
      reason: `Matched allowlisted desktop command: ${desktopCommand.tool}.`,
      language,
      desktopCommand,
    });
  }

  // 8. Default safe path: ordinary conversation (NEVER "unsupported desktop command")
  return makeClassification({
    intent: "conversation",
    confidence: 0.72,
    reason: "Defaulting unmatched natural language to conversational AI pipeline.",
    language,
  });
}

// ---------------------------------------------------------------------------
// Visual OS Agent shared schemas: pacing, 0..1000 grounding & risk gating
// ---------------------------------------------------------------------------

export type PacingMode = "deliberate" | "balanced" | "high_speed";

export interface PacingConfig {
  mode: PacingMode;
  captureFps: number;
  frameIntervalMs: number;
  actionDelayMs: number;
  verifyDelayMs: number;
  maxRetries: number;
}

export const PACING_CONFIGS: Record<PacingMode, PacingConfig> = {
  deliberate: {
    mode: "deliberate",
    captureFps: 0.5,
    frameIntervalMs: 2000,
    actionDelayMs: 180,
    verifyDelayMs: 350,
    maxRetries: 3,
  },
  balanced: {
    mode: "balanced",
    captureFps: 1.5,
    frameIntervalMs: 667,
    actionDelayMs: 60,
    verifyDelayMs: 200,
    maxRetries: 2,
  },
  high_speed: {
    mode: "high_speed",
    captureFps: 3.0,
    frameIntervalMs: 333,
    actionDelayMs: 10,
    verifyDelayMs: 100,
    maxRetries: 2,
  },
};

export function normalizePacingMode(raw: unknown): PacingMode {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "deliberate" || s === "slow") return "deliberate";
  if (s === "high_speed" || s === "high-speed" || s === "fast") return "high_speed";
  return "balanced";
}

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface NormalizedGroundingBox {
  x: number;
  y: number;
  w?: number;
  h?: number;
  label?: string;
  kind?: "circle" | "box" | "arrow";
}

export interface MappedPixelPoint {
  x: number;
  y: number;
  screenWidth: number;
  screenHeight: number;
}

export function isValidNormalizedCoord(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1000;
}

export function mapNormalizedToPixels(
  normX: number,
  normY: number,
  screenWidth: number,
  screenHeight: number,
): MappedPixelPoint | null {
  if (
    !isValidNormalizedCoord(normX) ||
    !isValidNormalizedCoord(normY) ||
    !Number.isFinite(screenWidth) ||
    !Number.isFinite(screenHeight) ||
    screenWidth < 320 ||
    screenWidth > 10000 ||
    screenHeight < 240 ||
    screenHeight > 10000
  ) {
    return null;
  }
  const sw = Math.round(screenWidth);
  const sh = Math.round(screenHeight);
  const x = Math.max(0, Math.min(sw - 1, Math.round((normX / 1000) * (sw - 1))));
  const y = Math.max(0, Math.min(sh - 1, Math.round((normY / 1000) * (sh - 1))));
  return { x, y, screenWidth: sw, screenHeight: sh };
}

export interface OverlayAnnotationLike {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  kind: "circle" | "box" | "arrow";
  color: string;
  durationMs: number;
  createdAt: number;
}

export function groundingBoxToOverlayAnnotation(
  box: NormalizedGroundingBox,
  opts?: { id?: string; color?: string; durationMs?: number; now?: number },
): OverlayAnnotationLike | null {
  if (!isValidNormalizedCoord(box.x) || !isValidNormalizedCoord(box.y)) {
    return null;
  }
  const rawW = box.w ?? 80;
  const rawH = box.h ?? 80;
  if (
    typeof rawW !== "number" ||
    typeof rawH !== "number" ||
    !Number.isFinite(rawW) ||
    !Number.isFinite(rawH) ||
    rawW <= 0 ||
    rawW > 1000 ||
    rawH <= 0 ||
    rawH > 1000
  ) {
    return null;
  }
  const x = Math.max(0, Math.min(0.999, box.x / 1000));
  const y = Math.max(0, Math.min(0.999, box.y / 1000));
  const w = Math.max(0.001, Math.min(1 - x, rawW / 1000));
  const h = Math.max(0.001, Math.min(1 - y, rawH / 1000));
  const now = opts?.now ?? Date.now();
  const kind = box.kind === "circle" || box.kind === "arrow" ? box.kind : "box";
  const label = (box.label || "Target")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return {
    id: opts?.id || `ground-${now}`,
    x,
    y,
    w,
    h,
    label: label || "Target",
    kind,
    color: opts?.color && /^#[0-9a-fA-F]{3,8}$/.test(opts.color) ? opts.color : "#34e1a1",
    durationMs: Math.max(1000, Math.min(30000, Math.round(opts?.durationMs ?? 4000))),
    createdAt: now,
  };
}

const HIGH_RISK_ACTION_RE =
  /\b(rm\s+-rf|rm\s+-r|delete\s+(?:the\s+|this\s+|all\s+|my\s+)?(?:files?|folders?|director(?:y|ies)|messages?|emails?|records?|data|accounts?|it)|remove\s+(?:the\s+|this\s+|all\s+|my\s+)?(?:files?|folders?|director(?:y|ies)|apps?|packages?)|erase\s+|empty\s+trash|trash\s+(?:the\s+|this\s+)?|wipe\s+(?:the\s+)?(?:disk|drive|my|all)|format\s+(?:the\s+|this\s+|my\s+)?(?:usb|disk|drive|partition)|shutdown|reboot|poweroff|send\s+(?:the\s+|this\s+|a\s+)?(?:email|mail|message|reply|dm|text|it)|(?:hit|press|click)\s+send|email\s+\w+|submit\s+(?:the\s+|this\s+)?(?:form|order|payment|application|it)|purchase\b|buy\s+|checkout|place\s+(?:the\s+)?order|pay\s+(?:now|for|with|the\s+)|complete\s+(?:the\s+)?payment|confirm\s+(?:the\s+)?(?:payment|order|purchase|delete|send)|wire\s+\$?\d|transfer\s+(?:money|funds)|overwrite\b|replace\s+(?:the\s+)?file|run\s+(?:shell|bash|sudo|command|this\s+script)|execute\s+(?:bash|shell|script|command)|sudo\s+|chmod\s+|curl\b[^|\n]*\|\s*(?:ba)?sh|git\s+push\s+--force|git\s+reset\s+--hard|apt\s+(?:install|remove|purge)|dpkg\s+-i|killall\b|drop\s+table|truncate\s+)\b/i;

export function isHighRiskActionPhrase(text: string): boolean {
  if (!text || typeof text !== "string") return false;
  return HIGH_RISK_ACTION_RE.test(text);
}

