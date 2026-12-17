import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { _electron as electron, expect, test } from '@playwright/test';
import { stopApp } from './stop-app.js';
import { build } from 'vite';

type Probe = { events: string[]; results: boolean[]; active: boolean; locked: boolean };
declare global {
  var guestProtections: {
    create(): Promise<void>;
    probe(who: 'owner' | 'guest', frame?: string): Promise<Probe | null>;
    click(who: 'owner' | 'guest', frame?: string): Promise<Probe>;
    processes(): number[];
    blankFrame(): Promise<Probe>;
    removeCross(): Promise<void>;
    leaveCross(): void;
    closed(): boolean;
    destroyed(): Promise<boolean>;
    selectNew(startPath?: string): Promise<void>;
    navigate(): Promise<void>;
    rewrite(): Promise<void>;
    popup(): Promise<void>;
    count(): number;
    popupProbe(): Promise<Probe>;
    failCapture(): Promise<boolean>;
    detach(): boolean;
  };
}

// A capture listener always cancels the native clipboard operation, even in the unprotected
// control. No test reads, pastes, or writes markers to the owner's system clipboard.
const fixture = `<!doctype html><body style="margin:0"><button style="width:90px;height:50px">Probe</button><script>
window.probe = {events:[], results:[], active:false, locked: !Object.getOwnPropertyDescriptor(Document.prototype, 'execCommand').writable};
for (const kind of ['copy','cut']) addEventListener(kind, event => {
  event.preventDefault(); event.stopImmediatePropagation(); probe.events.push(kind);
}, true);
function attempt() {
  probe.active = navigator.userActivation.isActive;
  const native = document.execCommand;
  probe.results = ['copy','CuT'].map(command => native.call(document, command));
}
document.querySelector('button').onclick = attempt;
attempt();
</script>`;

function mainSource(directory: string): string {
  const profile = fileURLToPath(new URL('../src/main/browser/guest-profile.ts', import.meta.url));
  return `
import { app, BrowserWindow, session } from 'electron';
import { createGuestProfile } from ${JSON.stringify(profile)};
import path from 'node:path';
app.setPath('userData', path.join(${JSON.stringify(directory)}, 'user-data'));
app.setPath('sessionData', path.join(${JSON.stringify(directory)}, 'session-data'));
app.on('window-all-closed', () => {});
// Fail the test on native lifecycle exceptions instead of showing an OS error dialog.
process.on('uncaughtException', error => { console.error(error); app.exit(1); });
const origin = 'https://guest.example';
const foreign = 'https://frame.example';
const fixture = ${JSON.stringify(fixture)};
let profile, guest, owner, control;
const destructions = new WeakMap();
const childSessions = new WeakMap();
const original = session.fromPartition;
const installed = new WeakSet();
session.fromPartition = function(partition, options) {
  const ses = original.call(session, partition, options);
  if (!installed.has(ses) && (partition.startsWith('guest-session:') || partition === 'protection-control')) {
    installed.add(ses);
    ses.protocol.handle('https', request => {
      const url = new URL(request.url);
      if (![origin, foreign].includes(url.origin)) throw new Error('Only synthetic fixture origins are allowed.');
      let body = fixture;
      if (url.pathname === '/') body += '<iframe id="same" src="/frame" style="position:absolute;left:0;top:100px;width:200px;height:70px;border:0"></iframe><iframe id="cross" src="' + foreign + '/frame" style="position:absolute;left:0;top:200px;width:200px;height:70px;border:0"></iframe>';
      return new Response(body, { headers: { 'content-type': 'text/html' } });
    });
  }
  return ses;
};
const c = who => who === 'owner' ? owner.webContents : guest.contents;
const frameOf = (who, id) => {
  const frames = c(who).mainFrame.framesInSubtree;
  if (!id) return c(who).mainFrame;
  return frames.find(frame => frame.url === (id === 'cross' ? foreign : origin) + '/frame');
};
const harness = {
  async create(startPath = '/') {
    owner = new BrowserWindow({show:false, webPreferences:{session:session.fromPartition('protection-control'), sandbox:true, contextIsolation:true, nodeIntegration:false}});
    await owner.loadURL(origin + '/');
    profile = await createGuestProfile({startUrl:origin+startPath, allowedOrigins:[origin,foreign]}, {
      pageCreated: page => {
        destructions.set(page.contents, new Promise(resolve => page.contents.once('destroyed', () => resolve())));
        const children = new Set();
        childSessions.set(page.contents, children);
        page.contents.debugger.on('message', (_event, method, params, parent) => {
          if (!parent && method === 'Target.attachedToTarget' && params.targetInfo?.type === 'iframe') children.add(params.sessionId);
        });
      }
    });
    guest = profile.page(profile.list()[0].id);
  },
  probe: async (who, frame) => frameOf(who,frame)?.executeJavaScript('typeof probe === "undefined" ? null : JSON.parse(JSON.stringify(probe))') ?? null,
  async click(who, frame) {
    const contents = c(who);
    const y = frame === 'same' ? 120 : frame === 'cross' ? 220 : 20;
    if (who === 'owner' && !contents.debugger.isAttached()) {
      contents.debugger.attach('1.3');
      await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', {enabled:true});
    }

    await contents.debugger.sendCommand('Input.dispatchMouseEvent', {type:'mouseMoved',x:20,y});
    await contents.debugger.sendCommand('Input.dispatchMouseEvent', {type:'mousePressed',x:20,y,button:'left',clickCount:1});
    await contents.debugger.sendCommand('Input.dispatchMouseEvent', {type:'mouseReleased',x:20,y,button:'left',clickCount:1});
    return harness.probe(who,frame);
  },
  navigate: () => guest.navigate(origin + '/replaced'),
  rewrite: () => guest.contents.executeJavaScript('document.open(); document.write(' + JSON.stringify(fixture) + '); document.close(); void 0'),
  selectNew: async (startPath = '/new') => { guest = await profile.open(origin + startPath); },
  removeCross() {
    const contents = guest.contents;
    const debuggerHandle = contents.debugger;
    if (frameOf('guest', 'cross').processId === contents.mainFrame.processId) throw new Error('The removed iframe must be out of process.');
    const children = childSessions.get(contents);
    if (children.size !== 1) throw new Error('Expected exactly one attached OOPIF.');
    const [child] = children;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        debuggerHandle.removeListener('message', message);
        contents.removeListener('destroyed', closed);
      };
      const closed = () => { cleanup(); reject(new Error('Removing the iframe closed the guest page.')); };
      const message = (_event, method, params) => {
        if (method === 'Target.detachedFromTarget' && params.sessionId === child) { cleanup(); resolve(); }
      };
      debuggerHandle.on('message', message);
      contents.once('destroyed', closed);
      void contents.executeJavaScript('document.getElementById("cross").remove(); void 0').catch(error => { cleanup(); reject(error); });
    });
  },
  leaveCross: () => { void guest.navigate(origin + '/new').catch(() => {}); },
  closed: () => profile.page(guest.id) === null,
  destroyed: async () => { await destructions.get(guest.contents); return guest.contents.isDestroyed(); },
  popup: () => guest.contents.executeJavaScript('window.open(' + JSON.stringify(origin + '/popup') + '); void 0', true),
  count: () => profile.list().length,
  async popupProbe() {
    const state = profile.list().find(page => page.id !== guest.id);
    const popup = profile.page(state.id).contents;
    if (popup.isLoading()) await new Promise(resolve => popup.once('did-stop-loading', resolve));
    return popup.executeJavaScript('JSON.parse(JSON.stringify(probe))');
  },
  blankFrame: () => guest.contents.executeJavaScript(\`(() => {
    const iframe = document.createElement('iframe'); document.body.append(iframe);
    const w = iframe.contentWindow;
    const result = {events:[],results:[],active:false,locked:!Object.getOwnPropertyDescriptor(w.Document.prototype,'execCommand').writable};
    for (const kind of ['copy','cut']) w.addEventListener(kind,event => {event.preventDefault();event.stopImmediatePropagation();result.events.push(kind)},true);
    result.results = ['copy','cut'].map(command => w.document.execCommand(command));
    return result;
  })()\`, true),
  detach() { guest.contents.debugger.detach(); return profile.page(guest.id) === null; },
  async failCapture() {
    const contents = guest.contents;
    const send = contents.debugger.sendCommand.bind(contents.debugger);
    contents.debugger.sendCommand = (method,...args) => method === 'Runtime.enable' ? Promise.reject(new Error('Synthetic Runtime.enable failure')) : send(method,...args);
    await profile.inspector.startCapture(contents.id).catch(() => {});
    return profile.page(guest.id) === null;
  },

  processes: () => guest.contents.mainFrame.framesInSubtree.map(frame => frame.processId),
};
globalThis.guestProtections = harness;
app.whenReady().then(async () => {
  control = new BrowserWindow({show:false,webPreferences:{sandbox:true}});
  await control.loadURL('about:blank');
}).catch(error => {console.error(error);app.exit(1);});`;
}

test('guest document barriers block legacy clipboard before DOM events and close on debugger loss', async () => {
  test.setTimeout(60_000);
  let app;
  const directory = await mkdtemp(path.join(tmpdir(), 'parley-guest-protections-'));
  try {
    const entry = path.join(directory, 'main.ts');
    await writeFile(entry, mainSource(directory));
    const require = createRequire(import.meta.url);
    await build({
      configFile: false,
      logLevel: 'warn',
      build: {
        target: 'node22',
        outDir: path.join(directory, 'entry'),
        emptyOutDir: true,
        lib: { entry, formats: ['es'], fileName: () => 'main.mjs' },
        rollupOptions: {
          external: ['electron', '@parley/host', '@parley/protocol', /^node:/],
          output: {
            paths: Object.fromEntries(
              ['@parley/host', '@parley/protocol'].map((name) => [
                name,
                pathToFileURL(require.resolve(name)).href,
              ]),
            ),
          },
        },
      },
    });
    app = await electron.launch({
      args: [
        path.join(directory, 'entry/main.mjs'),
        '--site-per-process',
        ...(process.platform === 'darwin' ? ['-ApplePersistenceIgnoreState', 'YES'] : []),
      ],
      env: { ...process.env, HOME: directory },
    });
    await app.firstWindow();
    await app.evaluate(() => globalThis.guestProtections.create());
    const control = await app.evaluate(() => globalThis.guestProtections.click('owner'));
    expect(control.locked).toBe(false);
    expect(control.active).toBe(true);
    expect(control.events).toContain('copy');
    expect(control.events).toContain('cut');
    const blocked = { events: [], results: [false, false], active: true, locked: true };
    for (const frame of [undefined, 'same', 'cross']) {
      await expect
        .poll(() =>
          app!.evaluate(
            (_electron: unknown, frame: string | undefined) =>
              globalThis.guestProtections.probe('guest', frame),
            frame,
          ),
        )
        .toMatchObject({ locked: true, events: [], results: [false, false] });
      await app.evaluate(
        (_electron: unknown, frame: string | undefined) =>
          globalThis.guestProtections.click('guest', frame),
        frame,
      );
      await expect
        .poll(() =>
          app!.evaluate(
            (_electron: unknown, frame: string | undefined) =>
              globalThis.guestProtections.probe('guest', frame),
            frame,
          ),
        )
        .toEqual(blocked);
    }
    expect(
      new Set(await app.evaluate(() => globalThis.guestProtections.processes())).size,
    ).toBeGreaterThan(1);
    expect(await app.evaluate(() => globalThis.guestProtections.blankFrame())).toMatchObject({
      locked: true,
      events: [],
      results: [false, false],
    });
    // Without a matching remove, losing the OOPIF Page agent still closes its page.
    await app.evaluate(() => globalThis.guestProtections.leaveCross());
    await expect.poll(() => app!.evaluate(() => globalThis.guestProtections.closed())).toBe(true);
    expect(await app.evaluate(() => globalThis.guestProtections.destroyed())).toBe(true);
    await app.evaluate(() => globalThis.guestProtections.selectNew('/'));
    await expect
      .poll(() =>
        app!.evaluate(async () =>
          Promise.all([undefined, 'same', 'cross'].map(frame => globalThis.guestProtections.probe('guest', frame))),
        ),
      )
      .toMatchObject([
        { locked: true, events: [], results: [false, false] },
        { locked: true, events: [], results: [false, false] },
        { locked: true, events: [], results: [false, false] },
      ]);
    await app.evaluate(() => globalThis.guestProtections.removeCross());
    expect(await app.evaluate(() => globalThis.guestProtections.closed())).toBe(false);
    expect(await app.evaluate(() => globalThis.guestProtections.click('guest'))).toEqual(blocked);
    await app.evaluate(() => globalThis.guestProtections.navigate());
    expect(await app.evaluate(() => globalThis.guestProtections.click('guest'))).toEqual(blocked);
    await app.evaluate(() => globalThis.guestProtections.rewrite());
    expect(await app.evaluate(() => globalThis.guestProtections.click('guest'))).toEqual(blocked);
    await app.evaluate(() => globalThis.guestProtections.popup());
    await expect.poll(() => app!.evaluate(() => globalThis.guestProtections.count())).toBe(2);
    expect(await app.evaluate(() => globalThis.guestProtections.popupProbe())).toMatchObject({
      locked: true,
      events: [],
      results: [false, false],
    });
    expect(await app.evaluate(() => globalThis.guestProtections.failCapture())).toBe(true);
    expect(await app.evaluate(() => globalThis.guestProtections.destroyed())).toBe(true);
    await app.evaluate(() => globalThis.guestProtections.selectNew());
    expect(await app.evaluate(() => globalThis.guestProtections.detach())).toBe(true);
    expect(await app.evaluate(() => globalThis.guestProtections.destroyed())).toBe(true);
  } finally {
    await stopApp(app ?? null);
    await rm(directory, { recursive: true, force: true });
  }
});
