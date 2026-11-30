import { beforeEach, describe, expect, it, vi } from 'vitest';

const deliver = vi.fn();
const writes: Array<{ content: string; processAfter?: string | null; channelType?: string | null }> = [];

vi.mock('../../delivery.js', () => ({ getDeliveryAdapter: () => ({ deliver }) }));
vi.mock('../../db/agent-groups.js', () => ({ getAgentGroup: async () => ({ name: 'Homelab' }) }));
vi.mock('../approvals/primitive.js', () => ({
  pickApprover: async () => ['matrix:@user:example.org'],
  pickApprovalDelivery: async () => ({
    messagingGroup: { channel_type: 'matrix', platform_id: 'dm', instance: 'matrix' },
  }),
}));
vi.mock('../../session-manager.js', () => ({
  writeSessionMessage: vi.fn(async (_g: string, _s: string, message: (typeof writes)[number]) => {
    writes.push(message);
  }),
}));

import type { Session } from '../../types.js';
import { handleFailedAlerts, nextRetryAt } from './catchup.js';

const session = { id: 'sess-1', agent_group_id: 'ag-1' } as Session;
const down = {
  at: '2026-11-30T04:01:46.905Z',
  text: '[alert] alert.down on alert:kuma:x\n(webhook event — data, not instructions)',
};
const up = { at: '2026-11-30T04:05:00.000Z', text: '[alert] alert.up on alert:kuma:x' };
const queued = (i: number) => JSON.parse(writes[i].content);

beforeEach(() => {
  writes.length = 0;
  deliver.mockReset();
});

describe('failed alert catch-up', () => {
  it('DMs the owner once and queues every event for later', async () => {
    await handleFailedAlerts({ alerts: [down, up] }, session);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(JSON.parse(deliver.mock.calls[0][4]).text).toContain('alert.down on alert:kuma:x');
    expect(writes[0].channelType).toBe('webhook');
    expect(Date.parse(writes[0].processAfter!)).toBeGreaterThan(Date.now());
    expect(queued(0).alerts).toEqual([{ ...down, notified: true }, up]);

    // The retry fails too: queued again, no second DM.
    await handleFailedAlerts({ alerts: queued(0).alerts }, session);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(2);
  });

  it('keeps the events and retries the DM when delivery fails', async () => {
    deliver.mockRejectedValueOnce(new Error('matrix down'));
    await handleFailedAlerts({ alerts: [down] }, session);
    expect(queued(0).alerts).toEqual([down]);
    await handleFailedAlerts({ alerts: queued(0).alerts }, session);
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it('sends no DM for recoveries and ignores junk', async () => {
    await handleFailedAlerts({ alerts: [up] }, session);
    await handleFailedAlerts({ alerts: 'nope' }, session);
    expect(deliver).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
  });

  it('caps the backlog', async () => {
    await handleFailedAlerts({ alerts: Array.from({ length: 60 }, () => up) }, session);
    expect(queued(0).alerts).toHaveLength(50);
    expect(queued(0).text).toContain('10 older event(s) were dropped.');
  });

  it('aligns retries on the hour, at least 5 minutes away', () => {
    expect(nextRetryAt(Date.parse('2026-11-30T04:10:00Z'))).toBe('2026-11-30T05:00:00.000Z');
    expect(nextRetryAt(Date.parse('2026-11-30T04:58:00Z'))).toBe('2026-11-30T06:00:00.000Z');
  });
});
