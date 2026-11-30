/**
 * Alert adapter — bearer-token check, then normalize monitor alerts to the
 * generic envelope.
 *
 * The only place alert-specific knowledge lives. Two body shapes:
 *
 *   Uptime Kuma webhook (default JSON body):
 *     { heartbeat: { status: 0|1|2|3, msg, time }, monitor: { id, name }, msg }
 *     status 0 DOWN → alert.down, 1 UP → alert.up, 2 PENDING / 3 MAINTENANCE
 *     → alert.warn. Kuma's "Test" button sends heartbeat and monitor null;
 *     that is acknowledged and never routed.
 *
 *   Generic (scripts, watchdogs, or a Kuma custom body):
 *     { origin, monitor, status: 'down'|'up'|'warn', msg?, id? }
 *
 * Envelope: source 'alert', type alert.<down|up|warn>, subject
 * alert:<origin>:<monitor> (both slugged to the subscription subject
 * charset), payload = the normalized fields only. The raw body is dropped:
 * a Kuma monitor object can carry URLs and headers nobody should see in a
 * chat transcript.
 *
 * Auth: `Authorization: Bearer <WEBHOOK_ALERT_TOKEN>`, compared in constant
 * time. Register at /webhook/alert via registerWebhookHandler in ../index.ts.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { log } from '../../../log.js';
import type { WebhookEvent } from '../event.js';
import { OversizeError, readBody } from './github.js';

/** Shortest token the module accepts; anything shorter is a config mistake. */
export const MIN_TOKEN_LENGTH = 32;

const MSG_MAX = 500;
const SLUG_MAX = 64;

export type AlertStatus = 'down' | 'up' | 'warn';

/** Constant-time bearer check. Hashing first makes the lengths equal. */
export function verifyBearer(token: string, header: string | undefined): boolean {
  if (!token || !header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  const a = createHash('sha256').update(token).digest();
  const b = createHash('sha256').update(m[1]).digest();
  return timingSafeEqual(a, b);
}

/** Lowercase, keep [a-z0-9_.-], collapse the rest to '-'. Empty → undefined. */
export function slug(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const s = String(value)
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, SLUG_MAX)
    .replace(/[-.]+$/, '');
  return s.length > 0 ? s : undefined;
}

export function alertSubject(origin: string, monitor: string): string {
  return `alert:${origin}:${monitor}`;
}

const STATUS_ALIASES: Record<string, AlertStatus> = {
  down: 'down',
  fail: 'down',
  failed: 'down',
  failing: 'down',
  error: 'down',
  critical: 'down',
  up: 'up',
  ok: 'up',
  recovered: 'up',
  resolved: 'up',
  warn: 'warn',
  warning: 'warn',
  pending: 'warn',
  degraded: 'warn',
  maintenance: 'warn',
};

export function parseStatus(value: unknown): AlertStatus | undefined {
  if (typeof value === 'number') return kumaStatus(value);
  if (typeof value !== 'string') return undefined;
  return STATUS_ALIASES[value.trim().toLowerCase()];
}

function kumaStatus(n: number): AlertStatus | undefined {
  if (n === 0) return 'down';
  if (n === 1) return 'up';
  if (n === 2 || n === 3) return 'warn';
  return undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  if (t.length === 0) return undefined;
  return t.length > MSG_MAX ? `${t.slice(0, MSG_MAX)}…` : t;
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export type AlertParse =
  { kind: 'event'; event: WebhookEvent } | { kind: 'test' } | { kind: 'invalid'; reason: string };

/**
 * Body → envelope. `deliveryId` from a header wins over one in the body.
 * Pure; no I/O.
 */
export function buildAlertEnvelope(body: Record<string, unknown>, deliveryId?: string): AlertParse {
  const isKuma = 'heartbeat' in body && (body.monitor === null || obj(body.monitor) !== undefined);
  if (isKuma) {
    const hb = obj(body.heartbeat);
    const mon = obj(body.monitor);
    if (!hb || !mon) return { kind: 'test' };
    const status = kumaStatus(Number(hb.status));
    if (!status) return { kind: 'invalid', reason: 'unknown heartbeat.status' };
    const monitor = slug(mon.name) ?? slug(mon.id);
    if (!monitor) return { kind: 'invalid', reason: 'monitor has no name' };
    const name = typeof mon.name === 'string' ? mon.name : monitor;
    const msg = text(hb.msg) ?? text(body.msg);
    const time = typeof hb.time === 'string' ? hb.time : undefined;
    const id = deliveryId ?? (time ? `kuma:${String(mon.id ?? monitor)}:${time}:${status}` : undefined);
    return { kind: 'event', event: envelope('kuma', monitor, name, status, msg, time, id) };
  }

  const origin = slug(body.origin);
  const monitor = slug(body.monitor);
  if (!origin) return { kind: 'invalid', reason: 'missing origin' };
  if (!monitor) return { kind: 'invalid', reason: 'missing monitor' };
  const status = parseStatus(body.status);
  if (!status) return { kind: 'invalid', reason: 'status must be down, up or warn' };
  const name = typeof body.monitor === 'string' ? body.monitor : monitor;
  const id = deliveryId ?? (typeof body.id === 'string' && body.id.length > 0 ? body.id : undefined);
  const time = typeof body.time === 'string' ? body.time : undefined;
  return { kind: 'event', event: envelope(origin, monitor, name, status, text(body.msg), time, id) };
}

function envelope(
  origin: string,
  monitor: string,
  name: string,
  status: AlertStatus,
  msg: string | undefined,
  time: string | undefined,
  deliveryId: string | undefined,
): WebhookEvent {
  const label = name.length > SLUG_MAX ? `${name.slice(0, SLUG_MAX)}…` : name;
  return {
    source: 'alert',
    type: `alert.${status}`,
    subject: alertSubject(origin, monitor),
    // `title` is what render.ts shows; the rest is for agents that read the
    // message content JSON.
    payload: {
      title: `${label} is ${status.toUpperCase()}${msg ? `: ${msg}` : ''}`,
      origin,
      monitor,
      status,
      ...(msg ? { msg } : {}),
      ...(time ? { time } : {}),
    },
    sender: origin,
    deliveryId: deliveryId ? `alert:${deliveryId}` : undefined,
  };
}

export interface AlertHandlerResult {
  status: number;
  json: { ok: boolean; matched?: number; delivered?: number; reason?: string };
}

/** Pure core of the raw HTTP handler — testable without sockets. */
export async function handleAlertRequest(
  req: IncomingMessage,
  res: ServerResponse,
  opts: { token: string; onEvent: (event: WebhookEvent) => Promise<AlertHandlerResult> },
): Promise<void> {
  const finish = (status: number, payload: AlertHandlerResult['json']): void => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };

  if (req.method !== 'POST') {
    finish(405, { ok: false, reason: 'POST only' });
    return;
  }

  // Auth before reading the body: unauthenticated callers get nothing parsed.
  if (!verifyBearer(opts.token, req.headers.authorization)) {
    log.warn('alert webhook: bad or missing bearer token');
    finish(401, { ok: false, reason: 'unauthorized' });
    return;
  }

  let body: Buffer;
  try {
    body = await readBody(req);
  } catch (err) {
    if (err instanceof OversizeError) {
      finish(413, { ok: false, reason: 'payload too large' });
      return;
    }
    finish(400, { ok: false, reason: 'failed to read body' });
    return;
  }

  let parsed: Record<string, unknown> | undefined;
  try {
    parsed = obj(JSON.parse(body.toString('utf8')));
  } catch {
    parsed = undefined;
  }
  if (!parsed) {
    finish(400, { ok: false, reason: 'invalid JSON object' });
    return;
  }

  const header = req.headers['x-alert-delivery'];
  const result = buildAlertEnvelope(parsed, typeof header === 'string' && header.length > 0 ? header : undefined);
  if (result.kind === 'test') {
    finish(200, { ok: true, reason: 'test notification; not routed' });
    return;
  }
  if (result.kind === 'invalid') {
    finish(400, { ok: false, reason: result.reason });
    return;
  }

  const out = await opts.onEvent(result.event);
  finish(out.status, out.json);
}
