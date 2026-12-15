import { expect, it } from 'vitest';
import * as protocol from './index.js';
import { METHODS } from './methods.js';
import { REMOTE_STAGES, b64urlEncode } from './remote/index.js';

const ref = { projectPath: '/synthetic/project', workId: 'work1', sessionId: 'session1' };
const guestKey = b64urlEncode(new Uint8Array(32).fill(2));
const routeId = b64urlEncode(new Uint8Array(16).fill(3));
const admission = { admissionId: 'a1', generation: 1 };
const invitation = { ...admission, routeId, expiresAt: 1000, webOrigin: 'https://guest.example.test' };

it('restricts guest lifecycle status and finish to strict owner refs with no local copy paths', () => {
  for (const name of ['guest.sessions.status', 'guest.sessions.finish'] as const) {
    const schema = protocol.guestOwnerMethodSchemas[name];
    expect(schema).toBeDefined();
    expect(schema.parse({ ref })).toEqual({ ref });
    expect(schema.safeParse({ ref, branch: 'chosen-by-client' }).success).toBe(false);
    expect(protocol.guestBridgeMethodSchemas).not.toHaveProperty(name);
    expect(METHODS).not.toHaveProperty(name);
    for (const stage of Object.values(REMOTE_STAGES)) expect(stage.methods).not.toContain(name);
    const result = { state: 'closed', result: { state: 'recoverable', error: 'writers-not-stopped' }, continuation: { available: false, reason: 'History and result remain available' } };
    expect(protocol.guestOwnerResultSchemas[name].parse(result)).toEqual(result);
    expect(protocol.guestOwnerResultSchemas[name].safeParse({ ...result, result: { ...result.result, copyPath: '/private/clone' } }).success).toBe(false);
  }
});

it('keeps owner and authenticated bridge chat requests in separate strict dictionaries', () => {
  const message = { type: 'chat.send', clientMsgId: 'retry1', text: 'Synthetic', attachmentIds: [] };
  const owner = protocol.guestOwnerMethodSchemas['guest.chat.request'];
  const bridge = protocol.guestBridgeMethodSchemas['guest.chat.request'];
  expect(owner, 'owner conversation request').toBeDefined();
  expect(bridge, 'authenticated guest conversation request').toBeDefined();
  expect(owner.parse({ ref, message })).toEqual({ ref, message });
  expect(bridge.parse({ ...admission, guestKey, message })).toEqual({ ...admission, guestKey, message });
  expect(owner.safeParse({ ref, message, guestKey }).success).toBe(false);
  expect(bridge.safeParse({ ...admission, guestKey, message, ref }).success).toBe(false);
  for (const field of ['author', 'ref', 'method', 'path']) {
    expect(bridge.safeParse({ ...admission, guestKey, message: { ...message, [field]: 'foreign' } }).success).toBe(false);
  }
  expect(METHODS).not.toHaveProperty('guest.chat.request');
  for (const stage of Object.values(REMOTE_STAGES)) expect(stage.methods).not.toContain('guest.chat.request');
  const result = { type: 'chat.ack', clientMsgId: 'retry1', id: 'm1', seq: 1 };
  expect(protocol.guestOwnerResultSchemas['guest.chat.request'].parse(result)).toEqual(result);
  expect(protocol.guestBridgeResultSchemas['guest.chat.request'].parse(result)).toEqual(result);
});

it('defines isolated owner operations requiring the full strict ref', () => {
  expect(protocol).toHaveProperty('guestOwnerMethodSchemas');
  const methods = protocol.guestOwnerMethodSchemas;
  for (const name of ['guest.invite.create', 'guest.invite.replace'] as const) {
    const params = { ref, guestName: 'Guest', expiresAt: 1000, webOrigin: invitation.webOrigin };
    expect(methods[name].parse(params)).toEqual(params);
    expect(methods[name].safeParse({ ...params, ref: { sessionId: 'session1' } }).success).toBe(false);
    expect(methods[name].safeParse({ ...params, ref: { ...ref, path: '/other' } }).success).toBe(false);
  }
  for (const name of ['guest.invite.status', 'guest.invite.revoke'] as const) {
    expect(methods[name].parse({ ref })).toEqual({ ref });
  }
  for (const name of Object.keys(methods)) {
    expect(METHODS).not.toHaveProperty(name);
    for (const stage of Object.values(REMOTE_STAGES)) expect(stage.methods).not.toContain(name);
  }
  const url = 'https://guest.example.test/#synthetic-secret';
  expect(protocol.guestOwnerResultSchemas['guest.invite.create'].parse({ ...admission, expiresAt: 1000, url })).toBeTruthy();
  expect(protocol.guestOwnerResultSchemas['guest.invite.status'].safeParse({ state: 'invited', ...invitation, guestName: 'Guest', url }).success).toBe(false);
});

it('defines addressed route acknowledgement and secret-free restoration over the private guest role', () => {
  expect(protocol).toHaveProperty('guestBridgeMethodSchemas');
  expect(protocol.guestBridgeHelloSchema.parse({ token: 'synthetic-token', protocol: 1, client: 'guest', features: ['guest-sessions-v1'] })).toBeTruthy();
  expect(protocol.guestBridgeHelloSchema.safeParse({ token: 'synthetic-token', protocol: 1, client: 'remote', features: ['guest-sessions-v1'] }).success).toBe(false);
  expect(protocol.guestBridgeHelloSchema.safeParse({ token: 'synthetic-token', protocol: 1, client: 'guest', features: [] }).success).toBe(false);
  const methods = protocol.guestBridgeMethodSchemas;
  expect(methods['guest.bridge.status'].parse({ available: true, relaySupported: true })).toBeTruthy();
  const boundRoute = { ...invitation, guestKey };
  expect(protocol.guestBridgeResultSchemas['guest.bridge.status'].parse({ routes: [boundRoute] })).toBeTruthy();
  expect(protocol.guestBridgeResultSchemas['guest.bridge.status'].safeParse({ routes: [{ ...boundRoute, psk: 'secret' }] }).success).toBe(false);
  expect(protocol.guestBridgeResultSchemas['guest.bridge.status'].safeParse({ routes: [invitation] }).success).toBe(false);
  const request = { requestId: 'r1', ...invitation };
  expect(protocol.guestBridgeEventSchemas['guest.route.register'].parse(request)).toEqual(request);
  expect(methods['guest.route.registered'].parse({ requestId: 'r1', ...admission, routeId, url: 'https://guest.example.test/#synthetic-secret' })).toBeTruthy();
  expect(methods['guest.route.failed'].parse({ requestId: 'r1', code: 'unavailable' })).toBeTruthy();
  expect(protocol.guestBridgeEventSchemas['guest.route.remove'].parse({ requestId: 'r1', ...admission, routeId })).toBeTruthy();
  expect(methods['guest.route.removed'].parse({ requestId: 'r1' })).toBeTruthy();
  for (const name of ['guest.admission.bind', 'guest.admission.check'] as const) {
    expect(methods[name].parse({ ...admission, guestKey })).toBeTruthy();
    expect(methods[name].safeParse({ ...admission, guestKey, ref }).success).toBe(false);
    expect(protocol.guestBridgeResultSchemas[name].parse({ ok: false, code: 'binding_uncertain' })).toBeTruthy();
    expect(protocol.guestBridgeResultSchemas[name].parse({ ok: true, ...admission, guestKey, state: 'pending', firstBinding: false })).toBeTruthy();
  }
  for (const schema of Object.values(protocol.guestBridgeEventSchemas)) {
    expect(schema.safeParse({ ...request, secret: 'synthetic-secret' }).success).toBe(false);
  }
});

it('requires the route allocated by Host in addressed registration', () => {
  const request = { requestId: 'r1', ...invitation };
  expect(protocol.guestBridgeEventSchemas['guest.route.register'].parse(request)).toEqual(request);
  const missingRoute = { requestId: 'r1', ...admission, expiresAt: 1000, webOrigin: invitation.webOrigin };
  expect(protocol.guestBridgeEventSchemas['guest.route.register'].safeParse(missingRoute).success).toBe(false);
});


it('owner availability and lifecycle results accept only validated commit and conversation metadata', () => {
  const availability = protocol.guestOwnerResultSchemas['guest.sessions.availability'];
  expect(availability.parse({ available: true })).toEqual({ available: true });
  const success = { available: true, baseCommit: 'a'.repeat(40) };
  expect(availability.parse(success)).toEqual(success);
  expect(availability.safeParse({ ...success, baseCommit: 'HEAD' }).success).toBe(false);
  expect(availability.safeParse({ available: false, reason: 'Unsupported', baseCommit: 'a'.repeat(40) }).success).toBe(false);
  for (const name of ['guest.sessions.status', 'guest.sessions.finish'] as const) {
    const schema = protocol.guestOwnerResultSchemas[name];
    const status = { state: 'shared', result: { state: 'none' }, continuation: { available: true }, sharedSeq: 1, closedSeq: null, presence: 'disconnected' };
    expect(schema.parse(status)).toEqual(status);
    for (const extra of [{ sharedSeq: -1 }, { closedSeq: 1.5 }, { sharedSeq: Number.MAX_SAFE_INTEGER + 1 }, { presence: 'online' }]) {
      expect(schema.safeParse({ ...status, ...extra }).success).toBe(false);
    }
  }
});

it('validates an optional working-site policy separately from the guest client origin', () => {
  const browser = { startUrl: 'https://site.example.test/path', allowedOrigins: ['https://site.example.test'] };
  const params = { ref, guestName: 'Guest', expiresAt: 1000, webOrigin: invitation.webOrigin, browser };
  for (const name of ['guest.invite.create', 'guest.invite.replace'] as const) {
    const schema = protocol.guestOwnerMethodSchemas[name];
    expect(schema.parse(params)).toEqual(params);
    for (const origin of ['http://site.example.test', 'https://*.example.test', 'https://site.example.test:8443', 'https://user:pass@site.example.test', 'https://site.example.test/path', 'https://site.example.test/', 'malformed']) {
      expect(schema.safeParse({ ...params, browser: { ...browser, allowedOrigins: [origin] } }).success).toBe(false);
    }
    for (const startUrl of ['http://site.example.test/path', 'https://other.example.test', 'https://user@site.example.test/path', 'https://site.example.test:8443/path']) {
      expect(schema.safeParse({ ...params, browser: { ...browser, startUrl } }).success).toBe(false);
    }
    expect(schema.safeParse({ ...params, browser: { ...browser, allowedOrigins: [] } }).success).toBe(false);
  }
});

it('keeps channel presence and browser authority in the private bridge and local owner dictionaries', () => {
  const proof = { ...admission, guestKey, channelId: 'channel-1' };
  expect(protocol.guestBridgeMethodSchemas['guest.peer.state']).toBeDefined();
  const peer = protocol.guestBridgeMethodSchemas['guest.peer.state'];
  expect(peer.parse({ ...proof, connected: true })).toEqual({ ...proof, connected: true });
  expect(peer.safeParse({ ...proof, connected: true, browser: {} }).success).toBe(false);
  expect(peer.safeParse({ ...proof, connected: true, channelId: '' }).success).toBe(false);
  const grant = { ...admission, channelId: 'channel-1', grantId: 'grant-1', expiresAt: 1000 };
  const verify = protocol.guestOwnerMethodSchemas['guest.browser.verify'];
  expect(verify.parse({ grant, pageId: 'page-1' })).toEqual({ grant, pageId: 'page-1' });
  expect(verify.safeParse({ grant: { ...grant, guestKey } }).success).toBe(false);
  expect(protocol.guestBridgeMethodSchemas).not.toHaveProperty('guest.browser.verify');
  expect(protocol.guestOwnerMethodSchemas).not.toHaveProperty('guest.browser.grant');
  expect(protocol.guestOwnerMethodSchemas).not.toHaveProperty('guest.peer.state');
  for (const name of ['guest.browser.verify', 'guest.browser.grant', 'guest.peer.state']) {
    expect(METHODS).not.toHaveProperty(name);
    for (const stage of Object.values(REMOTE_STAGES)) expect(stage.methods).not.toContain(name);
  }
});


it('keeps owner expectedPhase outside the strict shared chat message', () => {
  const message = { type: 'chat.send', clientMsgId: 'retry1', text: 'Synthetic', attachmentIds: [] };
  const schema = protocol.guestOwnerMethodSchemas['guest.chat.request'];
  for (const expectedPhase of ['preparation', 'shared', 'continuation']) expect(schema.parse({ ref, message, expectedPhase })).toEqual({ ref, message, expectedPhase });
  expect(schema.safeParse({ ref, message, expectedPhase: 'unknown' }).success).toBe(false);
  expect(protocol.guestBridgeMethodSchemas['guest.chat.request'].safeParse({ ...admission, guestKey, message, expectedPhase: 'shared' }).success).toBe(false);
  expect(schema.safeParse({ ref, message: { ...message, expectedPhase: 'shared' } }).success).toBe(false);
});
