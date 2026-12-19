import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  RotateCcw,
  Square,
  Volume2,
  BookOpen,
} from 'lucide-react';
import {
  prepareReadAloud,
  synthesizeCompanionTts,
  type CompanionLanguage,
  type ReadableSection,
} from '../../lib/companionApi';
import { startSpeechSynthesisKeepAlive } from '../../lib/commandPipeline';
import { computeSafeSpeechRate, isFastSynthVoice } from '../../lib/tts';

interface SmartScreenReaderBarProps {
  sourceText: string;
  language: CompanionLanguage;
  speechRate: number;
  onSpeechRateChange: (rate: number) => void;
  voiceName: string;
  geminiTtsAvailable: boolean;
  onReadVisibleScreenRequest: () => void;
  onExplainControlsRequest: () => void;
  stopSignalGeneration: number;
}

export function SmartScreenReaderBar({
  sourceText,
  language,
  speechRate,
  onSpeechRateChange,
  voiceName,
  geminiTtsAvailable,
  onReadVisibleScreenRequest,
  onExplainControlsRequest,
  stopSignalGeneration,
}: SmartScreenReaderBarProps) {
  const [sections, setSections] = useState<ReadableSection[]>([]);
  const [sectionIdx, setSectionIdx] = useState(0);
  const [sentenceIdx, setSentenceIdx] = useState(0);
  const [reading, setReading] = useState(false);
  const [paused, setPaused] = useState(false);
  const [customInput, setCustomInput] = useState('');
  const [statusNote, setStatusNote] = useState('Ready to read screen summaries, OCR text, or pasted content.');

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const runGenRef = useRef(0);
  const stopKeepAliveRef = useRef<(() => void) | null>(null);

  const haltPlayback = useCallback(() => {
    runGenRef.current += 1;
    stopKeepAliveRef.current?.();
    stopKeepAliveRef.current = null;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
      audioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore browser cancel errors
      }
    }
    setReading(false);
    setPaused(false);
  }, []);

  // Honor global priority Stop immediately
  useEffect(() => {
    if (stopSignalGeneration > 0) {
      haltPlayback();
      setStatusNote('Screen reader stopped immediately.');
    }
  }, [stopSignalGeneration, haltPlayback]);

  useEffect(() => () => haltPlayback(), [haltPlayback]);

  const speakSentence = useCallback(
    async (text: string, gen: number): Promise<boolean> => {
      if (gen !== runGenRef.current || !text.trim()) return false;

      // Try Gemini neural TTS first when configured on server
      if (geminiTtsAvailable) {
        try {
          const audio = await synthesizeCompanionTts({ text, language });
          if (gen !== runGenRef.current) return false;
          if (audio?.audioBase64) {
            return await new Promise<boolean>((resolve) => {
              const player = new Audio(`data:${audio.mimeType};base64,${audio.audioBase64}`);
              player.playbackRate = speechRate;
              audioRef.current = player;
              player.onended = () => {
                if (audioRef.current === player) audioRef.current = null;
                resolve(gen === runGenRef.current);
              };
              player.onerror = () => {
                if (audioRef.current === player) audioRef.current = null;
                resolve(false);
              };
              player.play().catch(() => resolve(false));
            });
          }
        } catch {
          // Fall through cleanly to browser SpeechSynthesis
        }
      }

      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        return false;
      }

      return await new Promise<boolean>((resolve) => {
        if (gen !== runGenRef.current) return resolve(false);
        const utter = new SpeechSynthesisUtterance(text);
        const voices = window.speechSynthesis.getVoices();
        const isTamil = language === 'ta-IN' || /[\u0B80-\u0BFF]/.test(text);
        const isHindi = language === 'hi-IN' || /[\u0900-\u097F]/.test(text);
        const chosen =
          (voiceName ? voices.find((v) => v.name === voiceName) : undefined) ||
          (isTamil ? voices.find((v) => v.lang.toLowerCase().startsWith('ta') && !isFastSynthVoice(v)) : undefined) ||
          (isTamil ? voices.find((v) => v.lang.toLowerCase().startsWith('ta')) : undefined) ||
          (isHindi ? voices.find((v) => v.lang.toLowerCase().startsWith('hi') && !isFastSynthVoice(v)) : undefined) ||
          (isHindi ? voices.find((v) => v.lang.toLowerCase().startsWith('hi')) : undefined) ||
          voices.find((v) => v.lang.toLowerCase().startsWith('en') && !isFastSynthVoice(v)) ||
          voices.find((v) => v.lang.toLowerCase().startsWith('en'));
        if (chosen) utter.voice = chosen;
        utter.lang = isTamil ? 'ta-IN' : isHindi ? 'hi-IN' : 'en-IN';
        utter.rate = computeSafeSpeechRate(speechRate, chosen);

        stopKeepAliveRef.current?.();
        stopKeepAliveRef.current = startSpeechSynthesisKeepAlive();

        const done = (ok: boolean) => {
          stopKeepAliveRef.current?.();
          stopKeepAliveRef.current = null;
          resolve(ok && gen === runGenRef.current);
        };
        utter.onend = () => done(true);
        utter.onerror = () => done(false);
        try {
          window.speechSynthesis.speak(utter);
        } catch {
          done(false);
        }
      });
    },
    [geminiTtsAvailable, language, speechRate, voiceName],
  );

  const playFrom = useCallback(
    async (list: ReadableSection[], startSec: number, startSent: number) => {
      haltPlayback();
      if (list.length === 0) {
        setStatusNote('Nothing to read yet. Analyze the screen or paste text below.');
        return;
      }
      const clampedSec = Math.max(0, Math.min(list.length - 1, startSec));
      const clampedSent = Math.max(0, Math.min(list[clampedSec].sentences.length - 1, startSent));
      const gen = runGenRef.current;

      setReading(true);
      setPaused(false);
      setSectionIdx(clampedSec);
      setSentenceIdx(clampedSent);

      for (let sIdx = clampedSec; sIdx < list.length; sIdx += 1) {
        const sec = list[sIdx];
        const firstSent = sIdx === clampedSec ? clampedSent : 0;
        setSectionIdx(sIdx);
        for (let i = firstSent; i < sec.sentences.length; i += 1) {
          if (gen !== runGenRef.current) return;
          setSentenceIdx(i);
          setStatusNote(`Reading ${sec.heading} (${i + 1}/${sec.sentences.length})`);
          const prefix = i === 0 ? `${sec.heading}. ` : '';
          await speakSentence(`${prefix}${sec.sentences[i]}`, gen);
        }
      }

      if (gen === runGenRef.current) {
        setReading(false);
        setPaused(false);
        setStatusNote('Finished reading all sections.');
      }
    },
    [haltPlayback, speakSentence],
  );

  const handleLoadAndRead = async (rawText: string) => {
    const text = rawText.trim();
    if (!text) {
      setStatusNote('No text available to read yet.');
      return;
    }
    try {
      const prepared = await prepareReadAloud(text);
      setSections(prepared.sections);
      await playFrom(prepared.sections, 0, 0);
    } catch {
      const fallback: ReadableSection[] = [{ heading: 'Screen Content', text, sentences: [text] }];
      setSections(fallback);
      await playFrom(fallback, 0, 0);
    }
  };

  const handleTogglePause = () => {
    if (!reading) return;
    if (audioRef.current) {
      if (paused) {
        void audioRef.current.play();
        setPaused(false);
      } else {
        audioRef.current.pause();
        setPaused(true);
      }
      return;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      if (paused) {
        window.speechSynthesis.resume();
        setPaused(false);
        setStatusNote('Resumed reading.');
      } else {
        window.speechSynthesis.pause();
        setPaused(true);
        setStatusNote('Paused reading.');
      }
    }
  };

  const currentSection = sections[sectionIdx];
  const currentSentence = currentSection?.sentences[sentenceIdx] ?? '';

  return (
    <section
      aria-label="Smart Screen Reader"
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[var(--color-border)]">
        <div className="flex items-center gap-2">
          <Volume2 size={16} className="text-[var(--color-accent)]" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-[var(--color-text)]">Smart Screen Reader</h2>
        </div>
        <div className="flex items-center gap-2 text-xs text-[var(--color-text-secondary)] tabular-nums">
          <label htmlFor="reader-speed" className="font-medium">
            Speed {speechRate.toFixed(2)}x
          </label>
          <input
            id="reader-speed"
            type="range"
            min={0.5}
            max={1.8}
            step={0.05}
            value={speechRate}
            onChange={(e) => onSpeechRateChange(Number(e.target.value))}
            className="w-24 accent-[var(--color-accent)] cursor-pointer"
          />
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => {
            if (sourceText.trim()) {
              void handleLoadAndRead(sourceText);
            } else {
              onReadVisibleScreenRequest();
            }
          }}
          className="inline-flex items-center gap-1.5 rounded-md bg-[var(--color-accent)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-on-accent)] hover:opacity-90 cursor-pointer"
        >
          <BookOpen size={14} aria-hidden="true" />
          Read Screen Summary
        </button>

        <button
          type="button"
          onClick={onExplainControlsRequest}
          className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)] cursor-pointer"
        >
          Explain Controls
        </button>

        <button
          type="button"
          onClick={handleTogglePause}
          disabled={!reading}
          aria-label={paused ? 'Resume screen reader' : 'Pause screen reader'}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2.5 py-1.5 text-xs font-medium text-[var(--color-text)] disabled:opacity-40 cursor-pointer"
        >
          {paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
          {paused ? 'Resume' : 'Pause'}
        </button>

        <button
          type="button"
          onClick={() => void playFrom(sections, sectionIdx, sentenceIdx)}
          disabled={sections.length === 0}
          aria-label="Repeat last sentence"
          className="inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1.5 text-xs text-[var(--color-text)] disabled:opacity-40 cursor-pointer"
        >
          <RotateCcw size={13} aria-hidden="true" />
          Repeat
        </button>

        <button
          type="button"
          onClick={() => void playFrom(sections, Math.max(0, sectionIdx - 1), 0)}
          disabled={sections.length === 0 || sectionIdx === 0}
          aria-label="Previous section"
          className="inline-flex items-center gap-0.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1.5 text-xs text-[var(--color-text)] disabled:opacity-40 cursor-pointer"
        >
          <ChevronLeft size={13} aria-hidden="true" />
          Prev
        </button>

        <button
          type="button"
          onClick={() => void playFrom(sections, Math.min(sections.length - 1, sectionIdx + 1), 0)}
          disabled={sections.length === 0 || sectionIdx >= sections.length - 1}
          aria-label="Next section"
          className="inline-flex items-center gap-0.5 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-2 py-1.5 text-xs text-[var(--color-text)] disabled:opacity-40 cursor-pointer"
        >
          Next
          <ChevronRight size={13} aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => {
            haltPlayback();
            setStatusNote('Reading stopped.');
          }}
          disabled={!reading}
          aria-label="Stop reading"
          className="inline-flex items-center gap-1 rounded-md border border-[var(--color-error)]/40 bg-[var(--color-error)]/10 px-2 py-1.5 text-xs font-medium text-[var(--color-error)] disabled:opacity-40 cursor-pointer"
        >
          <Square size={12} aria-hidden="true" />
          Stop Reader
        </button>
      </div>

      {/* Paste or selected text readout */}
      <div className="mt-2.5 flex gap-2">
        <input
          type="text"
          value={customInput}
          onChange={(e) => setCustomInput(e.target.value)}
          placeholder="Paste text or a paragraph to read aloud in English, Tamil, or Tanglish..."
          aria-label="Custom text to read aloud"
          className="flex-1 rounded-md border border-[var(--color-input-border)] bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs text-[var(--color-text)] placeholder:text-[var(--color-text-tertiary)]"
        />
        <button
          type="button"
          onClick={() => void handleLoadAndRead(customInput)}
          disabled={!customInput.trim()}
          className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg-secondary)] px-3 py-1.5 text-xs font-medium text-[var(--color-text)] hover:bg-[var(--color-bg-tertiary)] disabled:opacity-40 cursor-pointer"
        >
          Read Text
        </button>
      </div>

      <div aria-live="polite" className="mt-2 text-[11px] text-[var(--color-text-secondary)]">
        <span className="font-medium text-[var(--color-text)]">{statusNote}</span>
        {currentSentence && (
          <p className="mt-1 rounded bg-[var(--color-bg-secondary)] px-2 py-1 text-[var(--color-text)]">
            {currentSentence}
          </p>
        )}
      </div>
    </section>
  );
}
