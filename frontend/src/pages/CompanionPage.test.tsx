import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CompanionPage } from './CompanionPage';
import {
  decideCompanionApproval,
  executeCompanionTool,
  executeCompanionVoiceCommand,
  findSemanticElement,
  runLiveTask,
  triggerCompanionStop,
  updateDesktopSession,
} from '../lib/companionApi';

describe('CompanionPage SSR markup & companion API safety calls', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders Skydive-style companion UI with Phase 2 session status, task execution, semantic targeting, Stop, and Tamil/Tanglish options', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/companion']}>
        <CompanionPage />
      </MemoryRouter>,
    );

    expect(html).toContain('Ultron Desktop Companion');
    expect(html).toContain('STOP (Esc)');
    expect(html).toContain('Stop Ultron immediately');
    // Phase 2 Live Desktop Session Bar
    expect(html).toContain('Can see screen:');
    expect(html).toContain('Can control desktop:');
    expect(html).toContain('Allow Gemini Vision');
    expect(html).toContain('Take Over');
    expect(html).toContain('End Session');
    // Phase 2 Visual Awareness & Live Task Execution
    expect(html).toContain('Live Screen Awareness');
    expect(html).toContain('Full Screen');
    expect(html).toContain('Selected Window');
    expect(html).toContain('Live Task Execution');
    expect(html).toContain('Locate Target');
    expect(html).toContain('UNDERSTANDING');
    expect(html).toContain('AWAITING_APPROVAL');
    // Phase 1 Preserved Features
    expect(html).toContain('Smart Screen Reader');
    expect(html).toContain('Tamil (தமிழ்)');
    expect(html).toContain('Tanglish (Tamil + English)');
    expect(html).toContain('Push-to-Talk');
    expect(html).toContain('Continuous');
    expect(html).toContain('Plan Task');
    expect(html).toContain('Action Confirmations');
    expect(html).toContain('Linux Bridge');
    expect(html).toContain('Accessibility');
    // Must never render any Gemini API key input in the client UI
    expect(html).not.toContain('GEMINI_API_KEY');
  });

  it('posts priority Stop, session updates, semantic lookup, live task runs, and parameter-bound approval decisions cleanly', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === '/v1/companion/stop') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              generation: 4,
              abortedStreams: 1,
              cancelledApprovals: 2,
              agentNotified: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url === '/v1/companion/session') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              session: {
                state: 'paused',
                canSeeScreen: false,
                canControlDesktop: false,
                screenPermissionGranted: false,
                geminiVisionAuthorized: false,
                captureIntervalSec: 0,
                captureMode: 'full',
                frameFresh: false,
                frameAgeMs: null,
                frameMaxAgeMs: 15000,
                processedFrames: 0,
                skippedIdenticalFrames: 0,
                pausedReason: 'Manual takeover',
                lastError: null,
                updatedAt: Date.now(),
              },
              task: { id: null, request: '', state: 'IDLE', source: 'idle', currentStepIndex: -1, steps: [], activeTarget: null, screenAwarenessNote: '', verificationStatus: 'Paused', error: null, recoverySuggestion: null, startedAt: null, updatedAt: Date.now() },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url === '/v1/companion/elements/find') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              frameFresh: true,
              target: {
                found: true,
                query: 'Save',
                description: 'gedit: push button "Save"',
                tier: 'accessibility_tree',
                confidence: 0.96,
                intendedAction: 'click',
                safe: true,
                requiresApproval: true,
                needsClarification: false,
                candidates: [],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url === '/v1/companion/tasks/run') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: false,
              task: { id: 'tsk_1', request: 'Open browser', state: 'FAILED', source: 'deterministic', currentStepIndex: 0, steps: [], activeTarget: null, screenAwarenessNote: '', verificationStatus: 'Requires Local Linux Agent', error: 'Local Linux Agent is not connected.', recoverySuggestion: 'Pair local_agent/ultron_linux_agent.py.', startedAt: Date.now(), updatedAt: Date.now() },
              session: { state: 'disconnected', canSeeScreen: false, canControlDesktop: false, screenPermissionGranted: false, geminiVisionAuthorized: false, captureIntervalSec: 0, captureMode: 'full', frameFresh: false, frameAgeMs: null, frameMaxAgeMs: 15000, processedFrames: 0, skippedIdenticalFrames: 0, pausedReason: null, lastError: null, updatedAt: Date.now() },
              approvals: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url === '/v1/companion/tools/execute') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: false,
              status: 'requires_local_agent',
              executed: false,
              detail: 'Browser-Only Mode: requires local Linux desktop agent.',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url === '/v1/companion/voice-command') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              matched: true,
              ok: false,
              executed: false,
              verified: false,
              finalStage: 'local_agent_disconnected',
              stages: [
                { stage: 'command_received', label: 'Command received', ts: 1 },
                { stage: 'command_understood', label: 'Command understood', tool: 'set_brightness_relative', ts: 2 },
                { stage: 'connecting_to_desktop', label: 'Connecting to desktop', tool: 'set_brightness_relative', ts: 3 },
                { stage: 'local_agent_disconnected', label: 'Local agent disconnected', tool: 'set_brightness_relative', ts: 4 },
              ],
              reply: 'Cannot execute brightness adjustment because the Local Linux Agent is not connected.',
              tool: 'set_brightness_relative',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ ok: true, status: 'rejected', executed: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const stopRes = await triggerCompanionStop('Voice stop');
    expect(stopRes.ok).toBe(true);
    expect(stopRes.generation).toBe(4);
    expect(stopRes.cancelledApprovals).toBe(2);

    const sessionRes = await updateDesktopSession({ action: 'manual_takeover', reason: 'Manual takeover' });
    expect(sessionRes.ok).toBe(true);
    expect(sessionRes.session.state).toBe('paused');
    expect(sessionRes.session.canControlDesktop).toBe(false);

    const findRes = await findSemanticElement({ query: 'Save', intendedAction: 'click' });
    expect(findRes.ok).toBe(true);
    expect(findRes.target?.tier).toBe('accessibility_tree');
    expect(findRes.target?.confidence).toBe(0.96);

    const taskRes = await runLiveTask({ request: 'Open browser', language: 'en-IN' });
    expect(taskRes.task.state).toBe('FAILED');
    expect(taskRes.task.error).toContain('Local Linux Agent');

    const toolRes = await executeCompanionTool({ tool: 'read_clipboard', args: {} });
    expect(toolRes.executed).toBe(false);
    expect(toolRes.status).toBe('requires_local_agent');

    const voiceRes = await executeCompanionVoiceCommand('Increase brightness by 10%');
    expect(voiceRes.matched).toBe(true);
    expect(voiceRes.verified).toBe(false);
    expect(voiceRes.finalStage).toBe('local_agent_disconnected');
    expect(voiceRes.stages.map((s) => s.stage)).toContain('command_understood');

    const decisionRes = await decideCompanionApproval('apr_1', 'reject', 'hash123');
    expect(decisionRes.ok).toBe(true);
    expect(decisionRes.status).toBe('rejected');
  });
});

