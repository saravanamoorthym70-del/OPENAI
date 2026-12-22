import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  decideUaeVoiceApproval,
  emergencyStopUnifiedVoice,
  executeCompanionVoiceCommand,
  fetchUnifiedVoiceContext,
  interruptUnifiedVoice,
  sendUnifiedVoiceTurn,
} from './companionApi';
import { setAuthToken } from './workspaceApi';

describe('UVIB companion & voice API client', () => {
  beforeEach(() => {
    setAuthToken('uvib-test-token');
    vi.restoreAllMocks();
  });

  afterEach(() => {
    setAuthToken(null);
    vi.unstubAllGlobals();
  });

  it('sends Bearer token on /v1/voice/turn, /context, /interrupt, /stop-all, and /v1/uae/tasks/:id/approve', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url.startsWith('/v1/voice/context')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              context: {
                conversationId: 'conv_1',
                userId: 'alice',
                currentTaskId: null,
                activeUaeExecution: null,
                pendingApproval: null,
                lastFailure: null,
                lastRecoveryResult: null,
                currentApplicationContext: 'VS Code',
                interactionMode: 'voice',
                languagePreference: 'en-IN',
                updatedAt: 1,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            stoppedTasks: 1,
            cancelledJobs: 0,
            recognized_text: 'Check health',
            detected_language: 'en-IN',
            detected_intent: 'RELIABILITY_HEALTH',
            routing_target: 'reliability',
            task_id: null,
            execution_status: 'completed',
            permission_status: 'not_required',
            verification_status: 'verified',
            spoken_response: 'Diagnostics checked.',
            conversationId: 'conv_1',
            context: {
              conversationId: 'conv_1',
              userId: 'alice',
              currentTaskId: null,
              activeUaeExecution: null,
              pendingApproval: null,
              lastFailure: null,
              lastRecoveryResult: null,
              currentApplicationContext: null,
              interactionMode: 'voice',
              languagePreference: 'en-IN',
              updatedAt: 1,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const turn = await sendUnifiedVoiceTurn({
      transcript: 'Check health',
      conversationId: 'conv_1',
      language: 'en-IN',
    });
    expect(turn.routing_target).toBe('reliability');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/voice/turn',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer uvib-test-token' }),
      }),
    );

    const ctx = await fetchUnifiedVoiceContext('conv_1');
    expect(ctx.conversationId).toBe('conv_1');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/voice/context?conversationId=conv_1',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer uvib-test-token' }),
      }),
    );

    await interruptUnifiedVoice('Stop task');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/voice/interrupt',
      expect.objectContaining({ method: 'POST' }),
    );

    await emergencyStopUnifiedVoice('Stop all');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/voice/stop-all',
      expect.objectContaining({ method: 'POST' }),
    );

    await decideUaeVoiceApproval('uae_1', 'apr_1', 'approve');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/uae/tasks/uae_1/approve',
      expect.objectContaining({ method: 'POST' }),
    );

    await executeCompanionVoiceCommand('Open VS Code', undefined, { conversationId: 'conv_1', language: 'ta-Latn' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/companion/voice-command',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});
