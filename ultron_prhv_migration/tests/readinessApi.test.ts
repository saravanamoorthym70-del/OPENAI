import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readinessApi } from './readinessApi';

vi.mock('./workspaceApi', () => ({
  getAuthToken: () => 'prhv-test-token',
}));

describe('readinessApi', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends Bearer token on getReport, evaluate, and probeProviders', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, report: { overallStatus: 'PARTIALLY_READY' }, providers: [] }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await readinessApi.getReport();
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/readiness/report',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer prhv-test-token' }),
      }),
    );

    await readinessApi.evaluate(true);
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/readiness/evaluate',
      expect.objectContaining({ method: 'POST' }),
    );

    await readinessApi.probeProviders();
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/readiness/providers',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('surfaces backend error cleanly when readiness endpoint rejects', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({ ok: false, error: 'Authentication required.' }),
      }),
    );

    await expect(readinessApi.getReport()).rejects.toThrow(/Authentication required/i);
  });
});
