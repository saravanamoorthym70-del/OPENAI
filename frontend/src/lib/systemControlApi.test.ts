import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { systemControlApi } from './systemControlApi';

vi.mock('./workspaceApi', () => ({
  getAuthToken: () => 'test-memory-token',
}));

describe('systemControlApi', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('attaches Bearer auth header and hits parameterized :scope endpoints', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      status: 200,
      json: async () => ({ ok: true, revoked: true }),
    });
    vi.stubGlobal('fetch', fetchMock);

    await systemControlApi.grantScope('fs.copy', 60_000, 'test');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/permissions/fs.copy/grant',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-memory-token',
          'Content-Type': 'application/json',
        }),
      }),
    );

    await systemControlApi.revokeScope('fs.copy');
    expect(fetchMock).toHaveBeenCalledWith(
      '/v1/permissions/fs.copy/revoke',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('surfaces backend error cleanly when server rejects a Level 3 grant', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 403,
        json: async () => ({ ok: false, error: 'Level 3 restricted scope cannot be granted.' }),
      }),
    );

    await expect(systemControlApi.grantScope('system.disk_destroy')).rejects.toThrow(
      /Level 3 restricted/i,
    );
  });

  it('returns http status on runSystemTool and executeTerminal without swallowing errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        status: 409,
        json: async () => ({ ok: false, outcome: 'approval_required', error: 'Approval needed' }),
      }),
    );

    const term = await systemControlApi.executeTerminal({ command: 'npm', args: ['test'] });
    expect(term.ok).toBe(false);
    expect(term.status).toBe(409);
    expect(term.outcome).toBe('approval_required');

    const sys = await systemControlApi.runSystemTool('copy_file', { source: 'a', destination: 'b' });
    expect(sys.ok).toBe(false);
    expect(sys._httpStatus).toBe(409);
  });
});
