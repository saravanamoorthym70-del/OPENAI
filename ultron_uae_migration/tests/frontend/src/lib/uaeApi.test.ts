import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { uaeApi } from './uaeApi';

vi.mock('./workspaceApi', () => ({
  getAuthToken: () => 'uae-test-token',
}));

describe('uaeApi', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends Bearer token on previewPlan, startTask, decideApproval, and stopAll', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, goal: 'test', steps: [], task: { taskId: 't1' }, stoppedTasks: 1, cancelledJobs: 0 }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await uaeApi.previewPlan('show running processes');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/uae/plan',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer uae-test-token' }),
      }),
    );

    await uaeApi.decideApproval('t1', 'uap_1', 'approve');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/uae/tasks/t1/approvals/uap_1/decide',
      expect.objectContaining({ method: 'POST' }),
    );

    await uaeApi.stopAll();
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/uae/stop-all',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('throws clear backend error on HTTP rejection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ ok: false, error: 'Level 3 restricted scope cannot be approved.' }),
      }),
    );

    await expect(uaeApi.decideApproval('t1', 'uap_1', 'approve')).rejects.toThrow(/Level 3 restricted/i);
  });
});
