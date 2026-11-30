/**
 * Failed alert turns (local patch). A webhook route has no chat to send a
 * failure notice to, so the runner reports the unhandled alert events to the
 * host, which tells the owner and queues them for a later turn
 * (src/modules/webhook-router/catchup.ts).
 */
import type { MessageInRow } from './db/messages-in.js';
import { writeMessageOut } from './db/messages-out.js';

export interface AlertEntry {
  /** When the event first arrived. */
  at: string;
  text: string;
  /** The owner has already been told about this event. */
  notified?: boolean;
}

/** The alert events in a batch. A catch-up row unfolds into the events it carries. */
export function alertEntries(messages: MessageInRow[]): AlertEntry[] {
  return messages
    .filter((m) => m.channel_type === 'webhook' && m.platform_id === 'webhook:alert')
    .flatMap((m) => {
      try {
        const content = JSON.parse(m.content) as { text?: unknown; alerts?: AlertEntry[] };
        if (Array.isArray(content.alerts)) return content.alerts;
        return typeof content.text === 'string' ? [{ at: m.timestamp, text: content.text }] : [];
      } catch {
        return [];
      }
    });
}

/** Hand the alert events of failed turns back to the host. */
export async function reportFailedAlerts(turns: Array<{ alerts?: AlertEntry[] }>): Promise<void> {
  const alerts = turns.flatMap((turn) => turn.alerts ?? []);
  if (alerts.length === 0) return;
  await writeMessageOut({
    id: `alert-failed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'system',
    content: JSON.stringify({ action: 'alert_turn_failed', alerts }),
  });
}
