import { execFile } from 'node:child_process';
import {
  access,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  closeWorkDb,
  createGuestStore,
  createWork,
  findGuestSession,
  readMap,
  transitionSession,
  updateMap,
} from '@parley/core';
import type { GuestPreviewStatus, SessionRef } from '@parley/protocol';
import { createGuestSession } from './session.js';
import { createGuestPreview } from './preview.js';
import { createGuestLifecycle, guestCopyPath } from './lifecycle.js';
import { createGuestAccess } from './access.js';
import { copyPreviewDependencies } from './preview-files.js';

const exec = promisify(execFile);
let root: string;
let project: string;
let ref: SessionRef;
let clone: string;
let port: number;
let preview: ReturnType<typeof createGuestPreview>;
let other: ReturnType<typeof createServer>;
let otherPort: number;
let bypassPort: number;
let connections = 0;
const git = async (...args: string[]) =>
  (await exec('git', ['-C', project, ...args])).stdout.trim();
const unusedPort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-preview-')));
  project = path.join(root, 'project');
  await mkdir(project);
  port = await unusedPort();
  bypassPort = await unusedPort();
  connections = 0;
  other = createServer((socket) => {
    connections++;
    socket.destroy();
  });
  await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
  otherPort = (other.address() as { port: number }).port;
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('SYNTHETIC_PREVIEW_SECRET', 'synthetic-host-only');
  await exec('git', ['init', '-q', project]);
  await writeFile(path.join(project, '.gitignore'), 'node_modules/\nowner-secret\n');
  await writeFile(path.join(project, 'owner-secret'), 'synthetic-owner-secret');
  await writeFile(
    path.join(project, 'package.json'),
    JSON.stringify({
      name: 'synthetic-preview',
      version: '1.0.0',
      scripts: { dev: 'node dev.cjs' },
      dependencies: { 'fixture-dependency': '1.0.0' },
    }),
  );
  await writeFile(path.join(project, 'page.txt'), 'Initial preview');
  await writeFile(path.join(project, '.env'), 'synthetic-copy-secret');
  await writeFile(
    path.join(project, 'dev.cjs'),
    `
    const fs=require('node:fs'), http=require('node:http');
    const dependency=require('fixture-dependency');
    let outside='unexpected'; try { fs.readFileSync(${JSON.stringify(path.join(project, 'owner-secret'))}); } catch { outside='blocked'; }
    let dotenv='unexpected'; try { fs.readFileSync('.env'); } catch { dotenv='blocked'; }
    let broad='unexpected', network='unexpected';
    const wide=http.createServer();
    const bound=new Promise(resolve=>{wide.once('error',()=>{broad='blocked';resolve();});wide.listen(Number(process.env.PORT),'0.0.0.0',()=>wide.close(resolve));});
    const outbound=new Promise(resolve=>{const socket=require('node:net').connect(${otherPort},'127.0.0.1');socket.once('error',()=>{network='blocked';resolve();});socket.once('connect',()=>{socket.destroy();resolve();});});
    const bypassCode="require('node:net').createServer().once('error',error=>console.log(['EPERM','EACCES'].includes(error.code)?'blocked':error.code)).listen(${bypassPort},'0.0.0.0',()=>{console.log('unexpected');process.exit(1);})";
    const bypass=require('node:child_process').spawnSync(process.execPath,['-e',bypassCode],{env:{...process.env,NODE_OPTIONS:''},encoding:'utf8',timeout:1000}).stdout.trim();
    const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}); child.unref();
    fs.writeFileSync(require('node:path').join(process.env.HOME,'preview-check'),'separate home');
    const server=http.createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({address:server.address(),text:fs.readFileSync('page.txt','utf8'),dependency,outside,dotenv,broad,network,bypass,env:process.env.SYNTHETIC_PREVIEW_SECRET??null,home:process.env.HOME,child:child.pid}));});
    server.on('upgrade',(request,socket)=>{
      const accept=require('node:crypto').createHash('sha1').update(request.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: '+accept+'\\r\\n\\r\\n');
      socket.write(Buffer.concat([Buffer.from([0x81,13]),Buffer.from('Preview ready')]));
    });
    Promise.all([bound,outbound]).then(()=>server.listen(Number(process.env.PORT),process.env.HOST));
  `,
  );
  await git('add', '.');
  await git(
    '-c',
    'user.name=Synthetic',
    '-c',
    'user.email=test@example.test',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'Synthetic preview base',
  );
  const work = await createWork(project, { title: 'Synthetic preview' });
  ref = await createGuestSession(
    {
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      role: null,
      label: 'Preview',
      prompt: '',
    },
    {
      check: async () => {},
      live: () => true,
      ready: () => true,
      stop: async () => {},
      reapFailure: () => null,
      waitUntilReady: async () => {},
      launch: async (target) => {
        await updateMap(project, work.work.id, (map) => {
          transitionSession(map, target.sessionId, 'active');
        });
        return 'started';
      },
    },
  );
  clone = (await readMap(project, ref.workId)).sessions.find(
    (session) => session.id === ref.sessionId,
  )!.workspace!.path;
  preview = createGuestPreview({
    gate: { probesBlock: async () => null, reaperReady: async () => true },
  });
});
afterEach(async () => {
  await preview.stopAll();
  await new Promise<void>((resolve) => other.close(() => resolve()));
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
async function installLocalDependency() {
  const installed = path.join(project, 'node_modules', 'fixture-dependency');
  await mkdir(installed, { recursive: true });
  await writeFile(
    path.join(installed, 'package.json'),
    JSON.stringify({ name: 'fixture-dependency', version: '1.0.0', main: 'index.cjs' }),
  );
  await writeFile(path.join(installed, 'index.cjs'), "module.exports='isolated dependency';\n");
  await mkdir(path.join(project, 'node_modules', '.bin'));
  await symlink(
    '../fixture-dependency/index.cjs',
    path.join(project, 'node_modules', '.bin', 'fixture'),
  );
}

it('runs a real npm project with copied dependencies, updates HTTP, isolates secrets and reaps detached children', async () => {
  expect(await preview.start(ref, port)).toEqual({
    state: 'failed',
    reason: 'dependencies_missing',
  });
  await installLocalDependency();
  const started = await preview.start(ref, port, true);
  expect(started).toEqual({ state: 'running', url: `http://127.0.0.1:${port}` });
  const body = (await (await fetch(started.url!)).json()) as {
    text: string;
    dependency: string;
    outside: string;
    env: string | null;
    home: string;
    child: number;
  };
  expect(body).toMatchObject({
    text: 'Initial preview',
    dependency: 'isolated dependency',
    outside: 'blocked',
    dotenv: 'blocked',
    broad: 'blocked',
    network: 'blocked',
    bypass: 'blocked',
    env: null,
  });
  expect(connections).toBe(0);
  for (const address of Object.values(networkInterfaces())
    .flat()
    .filter((value) => value?.family === 'IPv4' && !value.internal)) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: address!.address, port });
      socket.setTimeout(300, () => {
        socket.destroy();
        resolve(false);
      });
      socket.once('error', () => resolve(false));
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
    });
    expect(connected).toBe(false);
  }
  expect(body.home).toBe(path.join(path.dirname(clone), 'preview-state', 'home'));
  expect(await realpath(path.join(clone, 'node_modules/.bin/fixture'))).toBe(
    path.join(path.dirname(clone), 'preview-state/node_modules/fixture-dependency/index.cjs'),
  );
  const upgraded = await new Promise<string>((resolve, reject) => {
    const socket = new WebSocket(started.url!.replace('http:', 'ws:'));
    socket.onmessage = (event) => {
      socket.close();
      resolve(String(event.data));
    };
    socket.onerror = () => reject(new Error('Synthetic websocket failed'));
  });
  expect(upgraded).toBe('Preview ready');
  await writeFile(path.join(clone, 'page.txt'), 'Updated preview');
  expect(await (await fetch(started.url!)).json()).toMatchObject({ text: 'Updated preview' });
  expect(await preview.stop(ref)).toEqual({ state: 'stopped' });
  await expect(fetch(started.url!)).rejects.toThrow();
  await expect(access(path.join(clone, 'node_modules'))).rejects.toThrow();
  await vi.waitFor(() => expect(() => process.kill(body.child, 0)).toThrow(), { timeout: 5000 });
  expect(
    await readFile(path.join(project, 'node_modules/fixture-dependency/index.cjs'), 'utf8'),
  ).toContain('isolated dependency');
});

it('omits only the ordinary Puppeteer Chromium download directory when copying dependencies', async () => {
  await installLocalDependency();
  const modules = path.join(project, 'node_modules');
  const cache = path.join(modules, 'puppeteer', '.local-chromium');
  await mkdir(cache, { recursive: true });
  const chromium = await open(path.join(cache, 'chrome'), 'wx');
  try {
    await chromium.truncate(64 * 1024 * 1024 + 1);
  } finally {
    await chromium.close();
  }
  await writeFile(path.join(modules, 'puppeteer', 'index.cjs'), 'module.exports=1;');
  const destination = path.join(root, 'copied-dependencies');
  await copyPreviewDependencies(modules, destination, () => {});
  await expect(access(path.join(destination, 'puppeteer', '.local-chromium'))).rejects.toThrow();
  expect(await readFile(path.join(destination, 'puppeteer', 'index.cjs'), 'utf8')).toBe(
    'module.exports=1;',
  );
  expect(
    await readFile(path.join(destination, 'fixture-dependency', 'index.cjs'), 'utf8'),
  ).toContain('isolated dependency');
  await access(path.join(cache, 'chrome'));
});

it.each(['puppeteer/.local-chromium', 'other/.local-chromium/chrome', 'puppeteer/chrome'])(
  'keeps the dependency file limit outside the omitted cache directory: %s',
  async (relative) => {
    const modules = path.join(project, 'node_modules');
    const file = path.join(modules, relative);
    await mkdir(path.dirname(file), { recursive: true });
    const handle = await open(file, 'wx');
    try {
      await handle.truncate(64 * 1024 * 1024 + 1);
    } finally {
      await handle.close();
    }
    await expect(
      copyPreviewDependencies(modules, path.join(root, 'copied-dependencies'), () => {}),
    ).rejects.toMatchObject({ reason: 'dependencies_unsafe', detail: 'size_limit' });
  },
);

it('does not omit or follow a Chromium cache link outside dependencies', async () => {
  const modules = path.join(project, 'node_modules');
  await mkdir(path.join(modules, 'puppeteer'), { recursive: true });
  await symlink(root, path.join(modules, 'puppeteer', '.local-chromium'));
  await expect(
    copyPreviewDependencies(modules, path.join(root, 'copied-dependencies'), () => {}),
  ).rejects.toMatchObject({ reason: 'dependencies_unsafe', detail: 'external_link' });
});

it.each([' ', '='])(
  'routes an Astro dev script with a fixed --port%s through only the selected broker',
  async (separator) => {
    await installLocalDependency();
    let internalPort: number;
    do {
      internalPort = await unusedPort();
    } while (internalPort === port);
    const packageFile = path.join(clone, 'package.json');
    const ownerPackage = await readFile(path.join(project, 'package.json'), 'utf8');
    const pkg = JSON.parse(await readFile(packageFile, 'utf8'));
    pkg.scripts.dev = `astro dev --port${separator}${internalPort}`;
    const packageText = JSON.stringify(pkg);
    await writeFile(packageFile, packageText);
    const astro = path.join(project, 'node_modules', 'astro');
    await mkdir(astro);
    await writeFile(
      path.join(astro, 'cli.cjs'),
      `#!/usr/bin/env node
    const { values } = require('node:util').parseArgs({args:process.argv.slice(3),options:{port:{type:'string',multiple:true},host:{type:'string'}}});
    if(process.argv[2]!=='dev'||values.port?.length!==1||Number(values.port[0])!==${internalPort}||values.host!=='127.0.0.1')throw new Error('Unexpected Astro flags');
    process.env.PORT=values.port[0];
    require(require('node:path').join(process.cwd(),'dev.cjs'));
  `,
      { mode: 0o755 },
    );
    await symlink('../astro/cli.cjs', path.join(project, 'node_modules', '.bin', 'astro'));
    const started = await preview.start(ref, port, true);
    expect(started).toEqual({ state: 'running', url: `http://127.0.0.1:${port}` });
    const body = await (await fetch(started.url!)).json();
    expect(body).toMatchObject({
      text: 'Initial preview',
      address: { address: '127.0.0.1', port },
      outside: 'blocked',
      dotenv: 'blocked',
      broad: 'blocked',
      network: 'blocked',
      bypass: 'blocked',
      env: null,
    });
    expect(connections).toBe(0);
    const unused = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        unused.once('error', reject);
        unused.listen(internalPort, '127.0.0.1', resolve);
      });
    } finally {
      await new Promise<void>((resolve) => unused.close(() => resolve()));
    }
    expect(await preview.stop(ref)).toEqual({ state: 'stopped' });
    await expect(fetch(started.url!)).rejects.toThrow();
    await vi.waitFor(() => expect(() => process.kill(body.child, 0)).toThrow(), { timeout: 5000 });
    await expect(access(path.join(clone, 'node_modules'))).rejects.toThrow();
    expect(await readFile(packageFile, 'utf8')).toBe(packageText);
    expect(await readFile(path.join(project, 'package.json'), 'utf8')).toBe(ownerPackage);
  },
);

it('refuses an occupied port and refuses owner dependency links outside node_modules', async () => {
  await installLocalDependency();
  const busy = createServer();
  await new Promise<void>((resolve) => busy.listen(port, '127.0.0.1', resolve));
  try {
    expect(await preview.start(ref, port, true)).toEqual({
      state: 'failed',
      reason: 'port_in_use',
    });
  } finally {
    await new Promise<void>((resolve) => busy.close(() => resolve()));
  }
  await symlink(path.join(project, 'owner-secret'), path.join(project, 'node_modules', 'outside'));
  expect(await preview.start(ref, port, true)).toMatchObject({
    state: 'failed',
    reason: 'dependencies_unsafe',
    detail: 'external_link',
  });
  expect(await readFile(path.join(project, 'owner-secret'), 'utf8')).toBe('synthetic-owner-secret');
});

it('here: refuses preview because the agent edits the owner folder directly', async () => {
  const here = await createGuestSession(
    { projectPath: project, workId: ref.workId, provider: 'claude', role: null, label: 'Here', prompt: '', mode: 'here' },
    {
      check: async () => {}, live: () => true, ready: () => true, stop: async () => {}, reapFailure: () => null, waitUntilReady: async () => {},
      launch: async (target) => {
        await updateMap(project, ref.workId, (map) => { transitionSession(map, target.sessionId, 'active'); });
        return 'started';
      },
    },
  );
  await expect(preview.start(here, port)).rejects.toMatchObject({ code: 'conflict', message: 'In here mode the agent edits your folder directly; run the site from it yourself' });
  expect(preview.status(here)).toEqual({ state: 'stopped' });
  expect(await preview.stop(here)).toEqual({ state: 'stopped' });
});

it('refuses preview launch after revoke and while a lifecycle operation owns the session', async () => {
  const store = createGuestStore(findGuestSession(ref)!);
  const token = store.claimOperation('finish');
  try {
    expect(await preview.start(ref, port)).toMatchObject({
      state: 'failed',
      reason: 'unavailable',
    });
  } finally {
    store.releaseOperation(token);
  }
  store.revoke();
  expect(await preview.start(ref, port)).toMatchObject({ state: 'failed', reason: 'unavailable' });
});

it.each(['revoke', 'finish', 'shutdown'] as const)(
  'owner %s stops preview and dependency material never enters the result',
  async (action) => {
    await installLocalDependency();
    const started = await preview.start(ref, port, true);
    expect(started.state).toBe('running');
    const attempt = path.dirname(clone);
    await mkdir(path.join(attempt, 'state'));
    await writeFile(path.join(attempt, 'own-secrets'), 'synthetic-secret-marker\n', {
      mode: 0o600,
    });
    await writeFile(path.join(clone, 'page.txt'), 'Owner result');
    const lifecycle = createGuestLifecycle({
      refs: () => [findGuestSession(ref)!],
      copyPath: guestCopyPath,
      cleanup: (target) => {
        void preview.stop(target).catch(() => {});
      },
      stopWriters: async (target) => {
        await preview.stop(target);
      },
      interrupt: () => 'not-active',
      canContinue: () => false,
    });
    const access = createGuestAccess({ preview, lifecycle, verifyPreparedFixture: () => {} });
    try {
      if (action === 'revoke') await access.owner('guest.invite.revoke', { ref });
      if (action === 'shutdown') await preview.stopAll();
      const result = await lifecycle.finish(ref);
      expect(result.result).toMatchObject({ state: 'published', cleanup: 'done' });
      await expect(fetch(started.url!)).rejects.toThrow();
      expect(await git('ls-tree', '-r', '--name-only', result.result.branch!)).not.toMatch(
        /node_modules|preview-state|guest-preview/,
      );
      expect(await git('show', `${result.result.branch}:page.txt`)).toBe('Owner result');
      expect(await git('status', '--short')).toBe('');
    } finally {
      access.stop();
    }
  },
);

it('cancels startup during dependency preparation and releases the broker and temporary link', async () => {
  await installLocalDependency();
  for (let i = 0; i < 100; i++)
    await writeFile(
      path.join(project, 'node_modules', 'fixture-dependency', `part-${i}.js`),
      'module.exports=1;',
    );
  const starting = preview.start(ref, port, true);
  await vi.waitFor(async () => {
    await access(path.join(path.dirname(clone), 'guest-preview.json'));
  });
  expect(await preview.stop(ref)).toEqual({ state: 'stopped' });
  expect(await starting).toEqual({ state: 'stopped' });
  await expect(access(path.join(clone, 'node_modules'))).rejects.toThrow();
  await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
});

it('recovers the preview receipt and detached process after the Host process exits', async () => {
  await installLocalDependency();
  const result = await exec(process.execPath, [
    '--import',
    'tsx',
    '--input-type=module',
    '-e',
    `
    import { createGuestPreview } from ${JSON.stringify(new URL('./preview.ts', import.meta.url).href)};
    const preview=createGuestPreview({gate:{probesBlock:async()=>null,reaperReady:async()=>true}});
    const status=await preview.start(${JSON.stringify(ref)},${port},true);
    if(status.state!=='running')throw new Error(JSON.stringify(status));
    const body=await (await fetch(status.url)).json();
    console.log(JSON.stringify({status,child:body.child}));
    process.exit(0);
  `,
  ]);
  const { child, status } = JSON.parse(result.stdout) as {
    child: number;
    status: GuestPreviewStatus;
  };
  expect(status.state).toBe('running');
  // A broken entry ahead of this one must not leave its processes running.
  await expect(preview.recover([{ ...ref, sessionId: 'synthetic-missing' }, ref])).rejects.toThrow('recovery incomplete');
  await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow(), { timeout: 5000 });
  await expect(access(path.join(clone, 'node_modules'))).rejects.toThrow();
  await expect(access(path.join(path.dirname(clone), 'guest-preview.json'))).rejects.toThrow();
  await expect(fetch(status.url!)).rejects.toThrow();
});

it.each(['hard_link', 'secret_configuration'] as const)(
  'reports the exact unsafe dependency reason: %s',
  async (detail) => {
    await installLocalDependency();
    if (detail === 'hard_link')
      await link(
        path.join(project, 'owner-secret'),
        path.join(project, 'node_modules', 'fixture-dependency', 'linked-secret'),
      );
    else
      await writeFile(
        path.join(project, 'node_modules', 'fixture-dependency', '.env'),
        'synthetic-private',
      );
    expect(await preview.start(ref, port, true)).toMatchObject({
      state: 'failed',
      reason: 'dependencies_unsafe',
      detail,
    });
    await expect(access(path.join(clone, 'node_modules'))).rejects.toThrow();
    expect(await readFile(path.join(project, 'owner-secret'), 'utf8')).toBe(
      'synthetic-owner-secret',
    );
  },
);
