import { expect, it } from 'vitest';
import * as protocol from './index.js';
import { METHODS } from './methods.js';
import { REMOTE_STAGES, b64urlEncode } from './remote/index.js';

const ref = { projectPath: '/synthetic/project', workId: 'work1', sessionId: 'session1' };
const guestKey = b64urlEncode(new Uint8Array(32).fill(2));
const routeId = b64urlEncode(new Uint8Array(16).fill(3));
const admission = { admissionId: 'a1', generation: 1 };
const invitation = { ...admission, routeId, expiresAt: 1000, webOrigin: 'https://guest.example.test' };

it('carries trusted only as the literal true in the session choice and the owner status', () => {
  const choice = { projectPath: '/synthetic/project', workId: 'work1', provider: 'claude' };
  expect(protocol.guestSessionChoiceSchema.parse({ ...choice, trusted: true })).toEqual({ ...choice, trusted: true });
  expect(protocol.guestSessionChoiceSchema.parse(choice)).toEqual(choice);
  for (const bad of [false, 'true', 1, null]) expect(protocol.guestSessionChoiceSchema.safeParse({ ...choice, trusted: bad }).success).toBe(false);
  const status = { state: 'prepared', result: { state: 'none' }, continuation: { available: true } };
  expect(protocol.guestSessionStatusSchema.parse({ ...status, trusted: true })).toEqual({ ...status, trusted: true });
  expect(protocol.guestSessionStatusSchema.safeParse({ ...status, trusted: false }).success).toBe(false);
});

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

it('owner creation chooses copy or here; a here result is in-place without a branch', () => {
  const choice = { projectPath: '/synthetic/project', workId: 'work1', provider: 'claude' };
  for (const name of ['guest.sessions.availability', 'guest.sessions.create'] as const) {
    const schema = protocol.guestOwnerMethodSchemas[name];
    const input = name === 'guest.sessions.create' ? { ...choice, label: 'Guest', prompt: '' } : choice;
    expect(schema.parse(input)).not.toHaveProperty('mode');
    for (const mode of ['copy', 'here'] as const) expect(schema.parse({ ...input, mode })).toMatchObject({ mode });
    expect(schema.safeParse({ ...input, mode: 'elsewhere' }).success).toBe(false);
  }
  const status = protocol.guestOwnerResultSchemas['guest.sessions.finish'];
  const inPlace = { state: 'closed', result: { state: 'in-place', cleanup: 'done' }, previousResult: { state: 'in-place', cleanup: 'done' }, continuation: { available: false } };
  expect(status.parse(inPlace)).toEqual(inPlace);
  expect(status.safeParse({ ...inPlace, result: { state: 'in-folder' } }).success).toBe(false);
});

it('validates an optional working-site policy separately from the guest client origin', () => {
  const browser = { startUrl: 'https://site.example.test/path', allowedOrigins: ['https://site.example.test'] };
  const params = { ref, guestName: 'Guest', expiresAt: 1000, webOrigin: invitation.webOrigin, browser };
  for (const name of ['guest.invite.create', 'guest.invite.replace'] as const) {
    const schema = protocol.guestOwnerMethodSchemas[name];
    expect(schema.parse(params)).toEqual(params);
    for (const origin of ['https://*.example.test', 'https://user:pass@site.example.test', 'https://site.example.test/path', 'https://site.example.test/', 'http://8.8.8.8', 'http://169.254.1.1', 'http://100.64.0.1', 'http://[fe80::1]', 'http://[2001:db8::1]', 'ws://localhost:3000', 'file:///etc/passwd', 'http://user@localhost:3000', 'http://localhost:0', 'malformed']) {
      expect(schema.safeParse({ ...params, browser: { ...browser, allowedOrigins: [origin] } }).success).toBe(false);
    }
    for (const startUrl of ['http://site.example.test/path', 'https://other.example.test', 'https://user@site.example.test/path', 'https://site.example.test:8443/path', 'wss://site.example.test/socket', 'ftp://site.example.test/']) {
      expect(schema.safeParse({ ...params, browser: { ...browser, startUrl } }).success).toBe(false);
    }
    expect(schema.safeParse({ ...params, browser: { ...browser, allowedOrigins: [] } }).success).toBe(false);
    const noStart = { allowedOrigins: browser.allowedOrigins };
    expect(schema.parse({ ...params, browser: noStart })).toEqual({ ...params, browser: noStart });
    // Общий браузер сессии без адресов приглашения: только вкладки владельца.
    expect(schema.safeParse({ ...params, browser: { allowedOrigins: [] } }).success).toBe(true);
    expect(schema.safeParse({ ...params, browser: { ...browser, startUrl: '' } }).success).toBe(false);
  }
});

it('requires the guest session ref in browser verification but not grant results', () => {
  const browser = { allowedOrigins: ['https://site.example.test'] };
  const grant = { ...admission, channelId: 'channel-1', grantId: 'grant-1', expiresAt: 1000 };
  const verify = protocol.guestOwnerResultSchemas['guest.browser.verify'];
  const issuedGrant = protocol.guestBridgeResultSchemas['guest.browser.grant'];
  expect(verify.parse({ ok: true, ref, browser })).toEqual({ ok: true, ref, browser });
  expect(issuedGrant.parse({ ok: true, grant })).toEqual({ ok: true, grant });
  expect(verify.safeParse({ ok: true, browser }).success).toBe(false);
  expect(issuedGrant.safeParse({ ok: true, ref, grant }).success).toBe(false);
});

it('accepts exact local and LAN site addresses with protocol and port', () => {
  const local = { startUrl: 'http://localhost:3000/cart', allowedOrigins: ['http://localhost:3000'] };
  const lan = { startUrl: 'http://192.168.1.5:8080/', allowedOrigins: ['http://192.168.1.5:8080', 'https://owner.example.test'] };
  const params = { ref, guestName: 'Guest', expiresAt: 1000, webOrigin: invitation.webOrigin };
  const schema = protocol.guestOwnerMethodSchemas['guest.invite.create'];
  expect(schema.parse({ ...params, browser: local })).toEqual({ ...params, browser: local });
  expect(schema.parse({ ...params, browser: lan })).toEqual({ ...params, browser: lan });
  for (const browser of [
    { ...local, allowedOrigins: ['https://localhost:3000'] },
    { ...local, startUrl: 'http://localhost:3001/cart' },
    { ...local, startUrl: 'http://127.0.0.1:3000/cart' },
  ]) {
    expect(schema.safeParse({ ...params, browser }).success).toBe(false);
  }
});

it('honours allowPublicSites for ordinary public sites only, never for local or private targets', () => {
  const schema = protocol.guestOwnerMethodSchemas['guest.invite.create'];
  const params = { ref, guestName: 'Guest', expiresAt: 1000, webOrigin: invitation.webOrigin };
  const publicPolicy = { startUrl: 'https://shop.example.test/cart', allowedOrigins: ['https://site.example.test'], allowPublicSites: true };
  expect(schema.parse({ ...params, browser: publicPolicy })).toEqual({ ...params, browser: publicPolicy });
  expect(schema.parse({ ...params, browser: { ...publicPolicy, startUrl: 'http://plain.example.test/' } })).toEqual({ ...params, browser: { ...publicPolicy, startUrl: 'http://plain.example.test/' } });
  for (const startUrl of ['http://localhost:3000/', 'http://192.168.1.5:8080/', 'http://127.0.0.1/', 'https://8.8.8.8/']) {
    expect(schema.safeParse({ ...params, browser: { ...publicPolicy, startUrl } }).success).toBe(false);
  }
  for (const extra of [{ allowPublicSites: false }, { allowPublicSites: 'yes' }]) {
    expect(schema.safeParse({ ...params, browser: { ...publicPolicy, ...extra } }).success).toBe(false);
  }
});

it('matches guest URLs against the policy with websocket transport pairing and public limits', () => {
  const policy = {
    allowedOrigins: ['https://site.example.test', 'http://localhost:3000', 'http://192.168.1.5:8080'],
  };
  expect(protocol.guestBrowserAllowsUrl(policy, 'https://site.example.test/path?q=1')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(policy, 'wss://site.example.test/socket')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(policy, 'http://site.example.test/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, 'ws://site.example.test/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, 'https://site.example.test:8443/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, 'http://localhost:3000/page')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(policy, 'ws://localhost:3000/socket')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(policy, 'http://localhost:3001/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, 'http://localhost/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, 'http://192.168.1.5:8080/')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(policy, 'http://192.168.1.6:8080/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, 'file:///etc/passwd')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, 'https://user@site.example.test/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, ' https://site.example.test/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(policy, 'https://site.example.test/\\@evil.test/')).toBe(false);
  const open = { allowedOrigins: ['https://site.example.test'], allowPublicSites: true as const };
  expect(protocol.guestBrowserAllowsUrl(open, 'https://any.example.test/')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(open, 'http://any.example.test/')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(open, 'wss://any.example.test/socket')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(open, 'ws://any.example.test/socket')).toBe(true);
  expect(protocol.guestBrowserAllowsUrl(open, 'https://any.example.test:8443/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(open, 'http://localhost:3000/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(open, 'http://x.localhost/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(open, 'http://deep.x.localhost:8080/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(open, 'http://2130706433/')).toBe(false);
  expect(protocol.guestBrowserAllowsUrl(open, 'https://[2001:db8::1]/')).toBe(false);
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


it('bounds the owner-only structured agent status to fixed states and issues', () => {
  const base = { state: 'shared', result: { state: 'none' }, continuation: { available: true } };
  for (const name of ['guest.sessions.status', 'guest.sessions.finish'] as const) {
    const schema = protocol.guestOwnerResultSchemas[name];
    for (const agent of [
      { state: 'ready' }, { state: 'working' }, { state: 'stopped' },
      { state: 'ready', issue: 'network' }, { state: 'ready', issue: 'authentication' },
      { state: 'ready', issue: 'rate_limit' }, { state: 'ready', issue: 'model' },
      { state: 'ready', issue: 'provider' }, { state: 'ready', issue: 'interrupted' },
      { state: 'stopped', issue: 'disconnected' },
    ]) {
      expect(schema.parse({ ...base, agent })).toEqual({ ...base, agent });
    }
    expect(schema.parse(base)).toEqual(base);
    for (const agent of [
      { state: 'idle' }, { state: 'ready', issue: 'unknown' },
      { state: 'stopped', stderr: 'raw cli output' }, { state: 'stopped', message: 'secret error text' },
      { state: 'ready', issue: 'network', threadId: 'thread-1' }, { state: 'ready', issue: 'network', cwd: '/private/copy' },
    ]) {
      expect(schema.safeParse({ ...base, agent }).success).toBe(false);
    }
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
