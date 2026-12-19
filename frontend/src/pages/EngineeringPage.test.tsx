import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EngineeringPage } from './EngineeringPage';
import { engineeringApi } from '../lib/engineeringApi';

describe('EngineeringPage SSR markup & autonomous engineering API client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders Engineering Console with all 7 operator controls, 13-stage pipeline, and tabs', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/engineering']}>
        <EngineeringPage />
      </MemoryRouter>,
    );

    expect(html).toContain('Engineering Console');
    expect(html).toContain('Start Task');
    expect(html).toContain('Pause');
    expect(html).toContain('Resume');
    expect(html).toContain('Stop Immediately');
    expect(html).toContain('Approve Changes');
    expect(html).toContain('Reject Changes');
    expect(html).toContain('Rollback');
    expect(html).toContain('Autonomous 13-Stage Execution Pipeline');
    expect(html).toContain('Repository Inspection');
    expect(html).toContain('Security Review');
    expect(html).toContain('Deliverable');
    expect(html).toContain('Plan &amp; Checkpoints');
    expect(html).toContain('Files &amp; Diffs');
    expect(html).toContain('Commands &amp; Tests');
    expect(html).toContain('Repairs &amp; Security');
    expect(html).toContain('Deliverables &amp; Report');
    expect(html).toContain('Engineering Memory');
    // Must never render any API key input
    expect(html).not.toContain('GEMINI_API_KEY');
  });

  it('invokes startTask, pauseTask, resumeTask, stopImmediately, decideApproval, rollback, and memory APIs cleanly', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/v1/engineering/tasks/start')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ task_id: 'eng-001', status: 'running', current_stage: 'repository_inspection' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/v1/engineering/tasks/pause')) {
        return Promise.resolve(
          new Response(JSON.stringify({ task_id: 'eng-001', status: 'paused' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/v1/engineering/tasks/resume')) {
        return Promise.resolve(
          new Response(JSON.stringify({ task_id: 'eng-001', status: 'running' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.endsWith('/v1/engineering/tasks/stop')) {
        return Promise.resolve(
          new Response(JSON.stringify({ task_id: 'eng-001', status: 'cancelled' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes('/v1/engineering/approvals/apr-1/decide')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return Promise.resolve(
          new Response(
            JSON.stringify({
              task_id: 'eng-001',
              status: body.approve ? 'running' : 'cancelled',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.endsWith('/v1/engineering/rollback')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ restored_files: ['src/demo.py'], state: { rollback_available: false } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.includes('/v1/engineering/memory')) {
        return Promise.resolve(
          new Response(JSON.stringify({ entries: [], removed: true, removed_count: 1 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ status: 'idle' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    });

    vi.stubGlobal('fetch', fetchMock);

    const started = await engineeringApi.startTask({ request: 'Inspect and test project' });
    expect(started.task_id).toBe('eng-001');
    expect(started.status).toBe('running');

    const paused = await engineeringApi.pauseTask();
    expect(paused.status).toBe('paused');

    const resumed = await engineeringApi.resumeTask();
    expect(resumed.status).toBe('running');

    const approved = await engineeringApi.decideApproval('apr-1', true, 'Verified diff');
    expect(approved.status).toBe('running');

    const stopped = await engineeringApi.stopImmediately();
    expect(stopped.status).toBe('cancelled');

    const rb = await engineeringApi.rollback();
    expect(rb.restored_files).toEqual(['src/demo.py']);

    const cleared = await engineeringApi.clearMemory();
    expect(cleared.removed_count).toBe(1);
  });
});
