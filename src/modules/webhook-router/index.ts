/**
 * Webhook-router module — route verified webhook events to subscribed agents.
 *
 * Registers the GitHub adapter's raw handler at /webhook/github (and the
 * alert adapter at /webhook/alert, bearer token WEBHOOK_ALERT_TOKEN) on the
 * shared webhook server (src/webhook-server.ts) via registerWebhookHandler
 * — no second port, no edits to the server file. Registration is gated on
 * the secret being configured: without WEBHOOK_GITHUB_SECRET the module is
 * inert (no route, one warn line) so a checkout without ingress doesn't
 * open a signature-check-less endpoint.
 *
 * Flow per request: verify HMAC-SHA256 (x-hub-signature-256) → normalize
 * to the generic envelope (source, type, subject, payload) → dedupe on
 * X-GitHub-Delivery → match subscriptions (source + subject glob + type
 * filters) → deliver to each target group's agent-shared session, waking
 * per the subscription's flag. Events with no subscription are dropped —
 * the drop is the allowlist (cjfinnell/homelab#86).
 */
import { registerDeliveryAction } from '../../delivery.js';
import { unguarded } from '../../guard/types.js';
import { registerWebhookHandler } from '../../webhook-server.js';
import { getAlertWebhookToken, getGitHubWebhookSecret } from '../../config.js';
import { log } from '../../log.js';
import { MIN_TOKEN_LENGTH, handleAlertRequest } from './adapters/alert.js';
import { handleGithubRequest } from './adapters/github.js';
import { handleFailedAlerts } from './catchup.js';
import { claimDeliveryId } from './dedupe.js';
import { deliverEvent } from './deliver.js';
import type { WebhookEvent } from './event.js';

/** Shared tail for every source: dedupe, match, deliver, report. */
async function routeEvent(event: WebhookEvent) {
  if (event.deliveryId && !claimDeliveryId(event.deliveryId)) {
    log.info(`${event.source} webhook: duplicate delivery ignored`, { deliveryId: event.deliveryId });
    return { status: 200, json: { ok: true, reason: 'duplicate delivery' } };
  }
  const outcome = await deliverEvent(event);
  return {
    status: 200,
    json: {
      ok: true,
      matched: outcome.matched,
      delivered: outcome.delivered,
      ...(outcome.droppedNoSubscription ? { reason: 'no subscription' } : {}),
    },
  };
}

registerDeliveryAction(
  'alert_turn_failed',
  handleFailedAlerts,
  unguarded('re-queues into the calling session; the only outward effect is a DM to the owner'),
);

const secret = getGitHubWebhookSecret();

if (secret) {
  registerWebhookHandler('github', (req, res) => handleGithubRequest(req, res, { secret, onEvent: routeEvent }));
} else {
  log.warn('webhook-router: WEBHOOK_GITHUB_SECRET not set — /webhook/github not registered');
}

// Alert source (Uptime Kuma, watchdog scripts). Same gate as GitHub: no
// token, no route. A short token is treated as unset.
const alertToken = getAlertWebhookToken();

if (alertToken.length >= MIN_TOKEN_LENGTH) {
  registerWebhookHandler('alert', (req, res) =>
    handleAlertRequest(req, res, { token: alertToken, onEvent: routeEvent }),
  );
} else if (alertToken) {
  log.warn(
    `webhook-router: WEBHOOK_ALERT_TOKEN shorter than ${MIN_TOKEN_LENGTH} chars — /webhook/alert not registered`,
  );
} else {
  log.warn('webhook-router: WEBHOOK_ALERT_TOKEN not set — /webhook/alert not registered');
}
