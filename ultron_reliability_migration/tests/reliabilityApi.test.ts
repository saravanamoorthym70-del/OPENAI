import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reliabilityApi } from './reliabilityApi';

vi.mock('./workspaceApi', () => ({
  getAuthToken: () => 'rrs-test-token',
}));

describe('reliabilityApi', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends Bearer token on diagnostics, planRecovery, executeRecovery, rollbackTask, and exportReport', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, report: { overallStatus: 'HEALTHY' }, plan: { strategy: 'retry_readonly' } }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await reliabilityApi.runDiagnostics();
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/reliability/diagnostics',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer rrs-test-token' }),
      }),
    );

    await reliabilityApi.planRecovery('task_1', 'step_1');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/reliability/recovery/plan',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ taskId: 'task_1', stepId: 'step_1' }),
      }),
    );

    await reliabilityApi.executeRecovery('task_1', 'step_1');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/reliability/recovery/execute',
      expect.objectContaining({ method: 'POST' }),
    );

    await reliabilityApi.rollbackTask('task_1');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/reliability/rollback/task_1',
      expect.objectContaining({ method: 'POST' }),
    );

    await reliabilityApi.exportReport();
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/reliability/export',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer rrs-test-token' }),
      }),
    );
  });

  it('surfaces backend conflict error cleanly when mutating retry is blocked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ ok: false, error: 'Automatic retry blocked: mutating operations require explicit user review.' }),
      }),
    );

    await expect(reliabilityApi.executeRecovery('task_1', 'step_m1')).rejects.toThrow(/mutating operations/i);
  });
});
