import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { alertEntries, reportFailedAlerts } from './alert-catchup.js';
import { closeSessionDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import type { MessageInRow } from './db/messages-in.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { extractRouting } from './formatter.js';

function row(platform: string, content: object): MessageInRow {
  return {
    id: 'm',
    kind: 'chat',
    timestamp: 't1',
    trigger: 1,
    platform_id: platform,
    channel_type: 'webhook',
    thread_id: null,
    content: JSON.stringify(content),
  } as MessageInRow;
}

beforeEach(() => {
  initTestSessionDb();
});
afterEach(() => {
  closeSessionDb();
});

describe('alert catch-up reporting', () => {
  it('collects alert events, unfolding catch-up rows and skipping other webhooks', () => {
    const rows = [
      row('webhook:github', { text: 'push' }),
      row('webhook:alert', { text: 'down' }),
      row('webhook:alert', { text: 'catch-up', alerts: [{ at: 't0', text: 'old', notified: true }] }),
    ];
    expect(alertEntries(rows)).toEqual([
      { at: 't1', text: 'down' },
      { at: 't0', text: 'old', notified: true },
    ]);
    expect(extractRouting(rows).alerts).toHaveLength(2);
  });

  it('writes one system action for the failed turns, and nothing without alerts', async () => {
    await reportFailedAlerts([{ alerts: [] }, {}]);
    expect(getUndeliveredMessages()).toHaveLength(0);
    await reportFailedAlerts([{ alerts: [{ at: 't1', text: 'down' }] }]);
    const [out] = getUndeliveredMessages();
    expect(out.kind).toBe('system');
    expect(JSON.parse(out.content)).toEqual({ action: 'alert_turn_failed', alerts: [{ at: 't1', text: 'down' }] });
  });
});
