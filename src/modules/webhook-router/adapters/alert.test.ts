/**
 * Alert adapter — bearer check, Kuma and generic normalization, and the
 * request handler's auth/cap/status behavior. Fake req/res, no sockets.
 */
import { EventEmitter, PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { describe, expect, it, vi } from 'vitest';

import { buildAlertEnvelope, handleAlertRequest, parseStatus, slug, verifyBearer } from './alert.js';
import { MAX_BODY_BYTES } from './github.js';

const TOKEN = 't'.repeat(40);

describe('verifyBearer', () => {
  it('accepts the right token, case-insensitive scheme', () => {
    expect(verifyBearer(TOKEN, `Bearer ${TOKEN}`)).toBe(true);
    expect(verifyBearer(TOKEN, `bearer ${TOKEN}`)).toBe(true);
  });

  it('rejects wrong, missing, or non-bearer credentials', () => {
    expect(verifyBearer(TOKEN, 'Bearer nope')).toBe(false);
    expect(verifyBearer(TOKEN, undefined)).toBe(false);
    expect(verifyBearer(TOKEN, TOKEN)).toBe(false);
    expect(verifyBearer('', 'Bearer ')).toBe(false);
  });
});

describe('slug and parseStatus', () => {
  it('slugs names into the subject charset', () => {
    expect(slug('Arr: Prowlarr (health)')).toBe('arr-prowlarr-health');
    expect(slug('openvpn-socks')).toBe('openvpn-socks');
    expect(slug(42)).toBe('42');
    expect(slug('!!!')).toBeUndefined();
    expect(slug('x'.repeat(100))!.length).toBe(64);
  });

  it('maps statuses and aliases', () => {
    expect(parseStatus('DOWN')).toBe('down');
    expect(parseStatus('resolved')).toBe('up');
    expect(parseStatus('pending')).toBe('warn');
    expect(parseStatus(0)).toBe('down');
    expect(parseStatus('exploded')).toBeUndefined();
  });
});

describe('buildAlertEnvelope', () => {
  it('normalizes an Uptime Kuma down heartbeat', () => {
    const r = buildAlertEnvelope({
      heartbeat: { status: 0, msg: 'timeout of 48000ms exceeded', time: '2026-11-29 20:01:02.123' },
      monitor: { id: 7, name: 'arr-prowlarr', url: 'http://cfin-truenas:30050/ping' },
      msg: '[arr-prowlarr] [🔴 Down] timeout',
    });
    expect(r.kind).toBe('event');
    if (r.kind !== 'event') return;
    expect(r.event).toMatchObject({
      source: 'alert',
      type: 'alert.down',
      subject: 'alert:kuma:arr-prowlarr',
      sender: 'kuma',
      deliveryId: 'alert:kuma:7:2026-11-29 20:01:02.123:down',
    });
    expect(r.event.payload.title).toBe('arr-prowlarr is DOWN: timeout of 48000ms exceeded');
    // The raw monitor object (URL, headers) never reaches the envelope.
    expect(JSON.stringify(r.event.payload)).not.toContain('cfin-truenas');
  });

  it('maps Kuma up, pending and maintenance', () => {
    const mon = { id: 1, name: 'm' };
    const t = (status: number) => {
      const r = buildAlertEnvelope({ heartbeat: { status }, monitor: mon });
      return r.kind === 'event' ? r.event.type : r.kind;
    };
    expect(t(1)).toBe('alert.up');
    expect(t(2)).toBe('alert.warn');
    expect(t(3)).toBe('alert.warn');
    expect(t(9)).toBe('invalid');
  });

  it('treats the Kuma test notification as a test', () => {
    expect(buildAlertEnvelope({ heartbeat: null, monitor: null, msg: 'Uptime Kuma Testing' }).kind).toBe('test');
  });

  it('normalizes the generic shape and keeps a caller id', () => {
    const r = buildAlertEnvelope({
      origin: 'watchdog',
      monitor: 'openvpn-socks',
      status: 'down',
      msg: 'restarted',
      id: 'r-1',
    });
    expect(r.kind === 'event' && r.event).toMatchObject({
      type: 'alert.down',
      subject: 'alert:watchdog:openvpn-socks',
      deliveryId: 'alert:r-1',
    });
  });

  it('prefers the header delivery id', () => {
    const r = buildAlertEnvelope({ origin: 'w', monitor: 'm', status: 'up', id: 'body' }, 'hdr');
    expect(r.kind === 'event' && r.event.deliveryId).toBe('alert:hdr');
  });

  it('rejects incomplete generic bodies', () => {
    expect(buildAlertEnvelope({ monitor: 'm', status: 'down' })).toMatchObject({
      kind: 'invalid',
      reason: 'missing origin',
    });
    expect(buildAlertEnvelope({ origin: 'o', status: 'down' })).toMatchObject({
      kind: 'invalid',
      reason: 'missing monitor',
    });
    expect(buildAlertEnvelope({ origin: 'o', monitor: 'm', status: 'meh' }).kind).toBe('invalid');
  });

  it('truncates long messages', () => {
    const r = buildAlertEnvelope({ origin: 'o', monitor: 'm', status: 'warn', msg: 'x'.repeat(2000) });
    expect(r.kind === 'event' && (r.event.payload.msg as string).length).toBe(501);
  });
});

// ── handleAlertRequest with fake req/res ──

function fakeReq(body: string, headers: Record<string, string>, method = 'POST'): IncomingMessage {
  const stream = new PassThrough();
  const req = stream as unknown as IncomingMessage;
  req.method = method;
  req.url = '/webhook/alert';
  (req as unknown as { headers: Record<string, string> }).headers = headers;
  stream.end(body);
  return req;
}

function fakeRes(): ServerResponse & { status?: number; body?: string } {
  const res = new EventEmitter() as unknown as ServerResponse & { status?: number; body?: string };
  res.writeHead = ((status: number) => {
    res.status = status;
    return res;
  }) as typeof res.writeHead;
  res.end = ((payload?: unknown) => {
    res.body = typeof payload === 'string' ? payload : '';
    res.emit('finish');
    return res;
  }) as typeof res.end;
  return res;
}

const auth = { authorization: `Bearer ${TOKEN}` };
const generic = JSON.stringify({ origin: 'watchdog', monitor: 'openvpn-socks', status: 'down' });

async function run(req: IncomingMessage, onEvent = vi.fn()) {
  const res = fakeRes();
  await handleAlertRequest(req, res, { token: TOKEN, onEvent });
  return res;
}

describe('handleAlertRequest', () => {
  it('authenticates, normalizes, and forwards to onEvent', async () => {
    const onEvent = vi.fn().mockResolvedValue({ status: 200, json: { ok: true, matched: 1 } });
    const res = await run(fakeReq(generic, auth), onEvent);
    expect(res.status).toBe(200);
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent.mock.calls[0][0]).toMatchObject({ source: 'alert', subject: 'alert:watchdog:openvpn-socks' });
  });

  it('answers 401 without a valid token and never calls onEvent', async () => {
    const onEvent = vi.fn();
    expect((await run(fakeReq(generic, {}), onEvent)).status).toBe(401);
    expect((await run(fakeReq(generic, { authorization: 'Bearer wrong' }), onEvent)).status).toBe(401);
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('answers 405 to non-POST', async () => {
    expect((await run(fakeReq('', auth, 'GET'))).status).toBe(405);
  });

  it('answers 400 to bad JSON or a bad shape', async () => {
    expect((await run(fakeReq('not json', auth))).status).toBe(400);
    expect((await run(fakeReq('[1,2]', auth))).status).toBe(400);
    expect((await run(fakeReq(JSON.stringify({ origin: 'o' }), auth))).status).toBe(400);
  });

  it('caps the body and answers 413', async () => {
    expect((await run(fakeReq('x'.repeat(MAX_BODY_BYTES + 1), auth))).status).toBe(413);
  });

  it('acknowledges the Kuma test notification without routing', async () => {
    const onEvent = vi.fn();
    const res = await run(fakeReq(JSON.stringify({ heartbeat: null, monitor: null, msg: 'Testing' }), auth), onEvent);
    expect(res.status).toBe(200);
    expect(res.body).toContain('test notification');
    expect(onEvent).not.toHaveBeenCalled();
  });
});
