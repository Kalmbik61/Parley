// Live re-check after T8, scenario D4 only (no prompt, no model turn): resume of the session that live-recheck.mjs left behind.
// LIVE_D4_FROM=<outDir of the live-recheck.mjs run> LIVE_PROJECT=<its project> node live-recheck-d4.mjs <outDir>
// Starts the host of this branch (packages/host/dist) with a temporary PARLEY_HOME, creates one Grok session on the real CLI in an
// already trusted folder and drives it through the host socket the way the window does.
//   LIVE_PROJECT=<an already trusted folder> node live-recheck.mjs <outDir>
// Rules of the run: the turn budget is checked before every pty.send; never Shift+Tab, Ctrl+O, a slash command or the keys 2 and 5
// (the guard throws on them); MCP dialogs are answered "allow once" only (feed.decide writes `3`, or Enter for the human path).
import { createRequire } from 'node:module';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// LIVE_DRY=1 runs the script against the stub CLI of the host tests (LIVE_GROK_BIN, LIVE_GROK_HOME): no model, no trust dialog.
const DRY = process.env.LIVE_DRY === '1';
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../../..');
const hostDir = join(repo, 'packages/host');
const out = resolve(process.argv[2] ?? join(here, 'live-out'));
const ctl = join(out, 'ctl');
mkdirSync(ctl, { recursive: true });
// Part D re-check: a folder the first run already trusted (no new trust entry), set by LIVE_PROJECT.
const project = realpathSync(resolve(process.env.LIVE_PROJECT ?? ''));
const FROM = undefined;
if (process.env.LIVE_DRY === '1') writeFileSync(join(project, 'stub-idle'), '');
const D4_FROM = resolve(process.env.LIVE_D4_FROM);
const parleyHome = join(D4_FROM, 'ph');
mkdirSync(parleyHome, { recursive: true });
const grokHome = process.env.LIVE_GROK_HOME ?? join(homedir(), '.grok');
const grokBin = process.env.LIVE_GROK_BIN ?? join(grokHome, 'bin', 'grok');
const prompt = (live, dry) => (DRY ? dry : live);

const t0 = performance.now();
const now = () => (performance.now() - t0) / 1000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const timeline = join(out, 'timeline.jsonl');
const tl = (kind, data) => appendFileSync(timeline, JSON.stringify({ t: +now().toFixed(3), kind, data }) + '\n');
const results = {};
const save = () => writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2));
const say = (text) => { console.log(`[${now().toFixed(1)}s] ${text}`); };

// ---- the guard and the log of everything written to the PTY -------------------------------------------------------
const FORBIDDEN = [['\x1b[Z', 'Shift+Tab'], ['\x0f', 'Ctrl+O']];
const FORBIDDEN_EXACT = [['2', 'Always allow (2)'], ['5', 'Never allow (5)']];
const spawns = [];
const requireHost = createRequire(join(hostDir, 'package.json'));
const nodePty = requireHost('node-pty');
const realSpawn = nodePty.spawn;
nodePty.spawn = (command, args, options) => {
  const pty = realSpawn(command, args, options);
  const rec = { n: spawns.length + 1, command, args, cwd: options.cwd, pid: pty.pid, t: now(), writes: [], out: [], exit: null };
  spawns.push(rec);
  tl('spawn', { n: rec.n, command, args, cwd: options.cwd, pid: pty.pid });
  const write = pty.write.bind(pty);
  pty.write = (data) => {
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('latin1');
    for (const [seq, name] of FORBIDDEN) if (text.includes(seq)) { tl('FORBIDDEN', { name, data: text }); throw new Error('forbidden key blocked: ' + name); }
    for (const [seq, name] of FORBIDDEN_EXACT) if (text === seq) { tl('FORBIDDEN', { name, data: text }); throw new Error('forbidden key blocked: ' + name); }
    rec.writes.push({ t: now(), data: text });
    tl('pty.write', { n: rec.n, data: text });
    return write(data);
  };
  pty.onData((data) => rec.out.push({ t: now(), data }));
  pty.onExit((exit) => { rec.exit = { t: now(), ...exit }; tl('pty.exit', { n: rec.n, ...exit }); });
  return pty;
};
const ptyNs = await import(pathToFileURL(requireHost.resolve('node-pty')).href);
if (ptyNs.spawn !== nodePty.spawn) throw new Error('the PTY guard is not in place: the host would spawn Grok unguarded');
const last = () => spawns.at(-1);
const writesSince = (t, rec = last()) => rec.writes.filter((write) => write.t >= t).map((write) => write.data);

// ---- the host ------------------------------------------------------------------------------------------------------
delete process.env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS;
if (process.env.LIVE_GROK_HOME === undefined) delete process.env.GROK_HOME;
else process.env.GROK_HOME = grokHome;
process.env.PARLEY_GROK_BIN = grokBin;
const { startHost } = await import(pathToFileURL(join(hostDir, 'dist/host.js')).href);
const { hostPaths } = await import(pathToFileURL(join(hostDir, 'dist/paths.js')).href);
const { grokMenu, grokComposer } = await import(pathToFileURL(join(hostDir, 'dist/grok/native-screen.js')).href);
const { PROTOCOL_VERSION } = await import(pathToFileURL(join(repo, 'packages/protocol/dist/index.js')).href);

const host = await startHost({ home: parleyHome });
const socketPath = hostPaths(parleyHome).socket;
const token = readFileSync(hostPaths(parleyHome).token, 'utf8');
const socket = createConnection(socketPath);
await new Promise((done, fail) => { socket.once('connect', done); socket.once('error', fail); });
let nextId = 0;
const pending = new Map();
const activity = [];
let carry = '';
socket.on('data', (chunk) => {
  carry += chunk.toString('utf8');
  for (let at = carry.indexOf('\n'); at !== -1; at = carry.indexOf('\n')) {
    const line = carry.slice(0, at);
    carry = carry.slice(at + 1);
    if (line === '') continue;
    const message = JSON.parse(line);
    if (message.id !== undefined && pending.has(message.id)) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error !== undefined) waiter.fail(new Error(JSON.stringify(message.error)));
      else waiter.done(message.result);
    } else if (message.event === 'activity.changed') {
      const state = message.data?.activity?.activity;
      activity.push({ t: now(), state });
      tl('activity', message.data?.activity);
    } else if (message.event !== undefined && message.event !== 'pty.output') {
      tl('event:' + message.event, message.data);
    }
  }
});
const call = (method, params) => new Promise((done, fail) => {
  const id = ++nextId;
  pending.set(id, { done, fail });
  socket.write(JSON.stringify({ id, method, params }) + '\n');
});
const notify = (method, params) => socket.write(JSON.stringify({ method, params }) + '\n');
await call('hello', { token, protocol: PROTOCOL_VERSION, client: 'live-check' });
say('host is up, home ' + parleyHome);

// ---- helpers -------------------------------------------------------------------------------------------------------
let ref;
let turns = Number(process.env.LIVE_TURNS_SPENT ?? 0);
const MAX_TURNS = 0;
const spendTurn = (why) => {
  if (turns >= MAX_TURNS) throw new Error('turn budget exhausted, refusing: ' + why);
  turns += 1;
  tl('TURN', { n: turns, why });
};
const screen = async () => (await call('pty.screenText', { ref })).lines;
const frameText = (lines) => lines.filter((line) => line.trim() !== '').join('\n');
const feed = async () => await call('feed.snapshot', { ref });
const items = async () => (await feed()).items;
const until = async (what, probe, timeoutMs, interval = 100) => {
  const start = performance.now();
  for (;;) {
    if (existsSync(join(ctl, 'abort'))) throw new Error('aborted by the verifier while waiting for: ' + what);
    const value = await probe();
    if (value) return value;
    if (performance.now() - start > timeoutMs) throw new Error('timeout: ' + what);
    await sleep(interval);
  }
};
const find = (list, kind, test = () => true) => list.find((item) => item.kind === kind && test(item));
const frames = join(out, 'frames');
mkdirSync(frames, { recursive: true });
const shot = async (name) => {
  const text = frameText(await screen());
  writeFileSync(join(frames, name + '.txt'), text + '\n');
  tl('frame', { name });
  return text;
};
const GATES = process.env.LIVE_GATES === undefined ? undefined : new Set(process.env.LIVE_GATES.split(',').filter(Boolean));
const gate = async (name) => {
  if (GATES !== undefined && !GATES.has(name)) return;
  writeFileSync(join(out, 'WAITING-' + name), '');
  say('gate ' + name + ': touch ' + join(ctl, name + '.go'));
  for (;;) {
    if (existsSync(join(ctl, 'abort'))) throw new Error('aborted by the verifier at gate ' + name);
    if (existsSync(join(ctl, name + '.go'))) return;
    await sleep(500);
  }
};
let generation;
const attach = async () => {
  const result = await call('pty.attach', { ref });
  generation = result.generation;
  return result;
};
/** The path of a human in Terminal: raw bytes through the PTY input of the window. */
const human = (data) => { tl('human.input', { data }); notify('pty.input', { ref, data, generation }); };

// ---- the journal tail and the feed poller (evidence with times) -----------------------------------------------------
let conversation;
let sessionDir;
const offsets = { 'updates.jsonl': 0, 'events.jsonl': 0 };
const tails = { 'updates.jsonl': '', 'events.jsonl': '' };
const feedSeen = new Map();
const firstSeen = (id, signature) => {
  const entry = feedSeen.get(id) ?? { first: now(), changes: [] };
  if (entry.signature !== signature) { entry.signature = signature; entry.changes.push(now()); }
  feedSeen.set(id, entry);
};
const brief = (update) => {
  const text = update?.content?.text ?? update?.content?.[0]?.content?.text;
  return { sessionUpdate: update?.sessionUpdate, ...(text === undefined ? {} : { text: String(text).slice(0, 120) }),
    ...(update?.toolCallId === undefined ? {} : { toolCallId: update.toolCallId }),
    ...(update?.status === undefined ? {} : { status: update.status }), ...(update?.stop_reason === undefined ? {} : { stop_reason: update.stop_reason }),
    ...(update?._meta?.['x.ai/tool'] === undefined ? {} : { tool: update._meta['x.ai/tool'] }),
    ...(update?.rawOutput?.UserAnswered === undefined ? {} : { answered: update.rawOutput.UserAnswered.answers?.map((a) => a.picked) }) };
};
function tailJournal() {
  if (sessionDir === undefined) return;
  for (const file of Object.keys(offsets)) {
    let size;
    try { size = statSync(join(sessionDir, file)).size; } catch { continue; }
    if (size < offsets[file]) { offsets[file] = 0; tails[file] = ''; }
    if (size === offsets[file]) continue;
    const bytes = readFileSync(join(sessionDir, file)).subarray(offsets[file], size);
    offsets[file] = size;
    const lines = (tails[file] + bytes.toString('utf8')).split('\n');
    tails[file] = lines.pop();
    for (const line of lines) {
      if (line === '') continue;
      let entry;
      try { entry = JSON.parse(line); } catch { tl('journal.bad', { file, line: line.slice(0, 200) }); continue; }
      if (file === 'events.jsonl') tl('journal.events', entry);
      else if (entry.params?.update?.sessionUpdate === 'hook_execution') continue;
      else tl('journal.updates', { method: entry.method, ...brief(entry.params?.update) });
    }
  }
}
const encodedCwd = () => encodeURIComponent(realpathSync(project));
const findSessionDir = (id) => join(grokHome, 'sessions', encodedCwd(), id);
const journalPoller = setInterval(() => { try { tailJournal(); } catch (error) { tl('journal.error', String(error)); } }, 50);
let polling = false;
const feedPoller = setInterval(async () => {
  if (ref === undefined || polling) return;
  polling = true;
  try {
    const snapshot = await feed();
    for (const item of snapshot.items) {
      const view = JSON.stringify({ kind: item.kind, text: typeof item.text === 'string' ? item.text.slice(0, 120) : undefined, state: item.state,
        interrupted: item.interrupted, answers: item.answers, toolName: item.toolName });
      firstSeen(item.id ?? item.cardId ?? JSON.stringify(item).slice(0, 40), view);
    }
    const signature = JSON.stringify([snapshot.decisions, snapshot.items.map((item) => [item.kind, item.state, item.interrupted])]);
    if (signature !== feedPoller.last) { feedPoller.last = signature; tl('feed', { decisions: snapshot.decisions, items: snapshot.items.map((item) => ({
      id: item.id ?? item.cardId, kind: item.kind, text: typeof item.text === 'string' ? item.text.slice(0, 120) : undefined, state: item.state,
      interrupted: item.interrupted, answers: item.answers, toolName: item.toolName, questions: item.questions?.map((q) => ({ question: q.question, options: q.options?.map((o) => o.label) })),
      permissionOptions: item.permissionOptions?.map((o) => o.name) })) }); }
  } catch (error) { tl('feed.error', String(error)); } finally { polling = false; }
}, 100);
let lastFrame = '';
const frameRecorder = setInterval(async () => {
  if (ref === undefined || last() === undefined || last().exit !== null) return;
  try {
    const text = frameText(await screen());
    if (text !== lastFrame) { lastFrame = text; appendFileSync(join(out, 'frames.jsonl'), JSON.stringify({ t: +now().toFixed(3), spawn: last().n, text }) + '\n'); }
  } catch { /* the session may be gone */ }
}, 500);


const events = () => {
  try { return readFileSync(join(sessionDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
};
const updates = () => {
  try { return readFileSync(join(sessionDir, 'updates.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
};
const turnOpenInJournal = async () => { const e = events(); return e.filter((event) => event.type === 'turn_started').length > e.filter((event) => event.type === 'turn_ended').length; };
const turnsInJournal = () => events().filter((event) => event.type === 'turn_started').length;

const textOfFeed = (entries) => entries;
const guarded = async (id, body) => { try { await body(); } catch (error) { record(id, 'fail', { ...(results[id] ?? {}), error: String(error?.message ?? error) }); tl('scenario.error', { id, error: String(error?.stack ?? error) }); } };
const record = (id, status, evidence) => { results[id] = { ...evidence, status }; save(); say(`${id}: ${status}`); };
try {
  ref = JSON.parse(readFileSync(join(D4_FROM, 'ref.json'), 'utf8'));
  const earlier = JSON.parse(readFileSync(join(D4_FROM, 'results.json'), 'utf8'));
  conversation = earlier.conversation;
  sessionDir = earlier.sessionDir;
  const layer = readFileSync(join(D4_FROM, 'layer.txt'), 'utf8');
  writeFileSync(join(out, 'layer.txt'), layer);
  const layerLine = layer.split('\n').map((line) => line.trim()).find((line) => line.length >= 20);
  const lastFeed = readFileSync(join(D4_FROM, 'timeline.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.kind === 'feed').at(-1);
  const before = lastFeed.data.items;
  const sysFile = join(sessionDir, 'system_prompt.txt');
  const sysBefore = readFileSync(sysFile, 'utf8');
  const turnsBeforeStop = turnsInJournal();
  const eventsBefore = events().slice(-4).map((event) => event.type + (event.outcome ? ':' + event.outcome : ''));
  await sleep(3000);
  const autoStarted = spawns.length > 0;
  const tResume = now();
  if (!autoStarted) await call('sessions.resume', { ref });
  await until('a spawn', () => spawns.length > 0, 30_000);
  const argv = last().args;
  await attach();
  // The resumed TUI may show a notice with a dialog-like bar (`┃ Turn failed …`) that hides the composer from grokComposer: wait for the box itself.
  await until('the composer box after resume', async () => (await screen()).some((line) => /^\s*│ ❯\s*│$/.test(line)), 60_000);
  const tReady = now();
  await sleep(2500);
  const after = (await items()).map((item) => ({ id: item.id ?? item.cardId, kind: item.kind, state: item.state, text: typeof item.text === 'string' ? item.text.slice(0, 60) : undefined }));
  const ids = after.map((item) => item.id);
  const sysAfter = readFileSync(sysFile, 'utf8');
  const resumeAt = argv.indexOf('--resume');
  const rulesAt = argv.indexOf('--rules');
  const dup = ids.length - new Set(ids).size;
  const closed = (list) => list.filter((item) => item.kind === 'permission' && item.state !== 'pending').length;
  const turnsB = before.filter((item) => item.kind === 'turn').length;
  const turnsA = after.filter((item) => item.kind === 'turn').length;
  const promptsB = before.filter((item) => item.kind === 'prompt').map((item) => item.text);
  const promptsA = after.filter((item) => item.kind === 'prompt').map((item) => item.text);
  const frame = await shot('D4-after-resume');
  const composer = grokComposer(await screen()) ?? null;
  record('D4', resumeAt !== -1 && argv[resumeAt + 1] === conversation && rulesAt !== -1 && argv[rulesAt + 1] === layer && sysAfter.includes(layerLine ?? '\0') && dup === 0
    && turnsA === turnsB && JSON.stringify(promptsA) === JSON.stringify(promptsB) && turnsInJournal() === turnsBeforeStop && composer?.empty === true ? 'pass' : 'fail', {
    hostSeesEmptyComposer: composer?.empty === true, screenHasDialogBar: (await screen()).some((line) => /^\s{0,3}┃/.test(line)),
    note: 'the session was stopped by the end of the D1-D3 run; resumed by a new host on the same PARLEY_HOME (no prompt, no model turn). "Before" is the last feed snapshot of that run.',
    hostResumedByItself: autoStarted, argv: argv.map((arg, index) => (index === rulesAt + 1 && rulesAt !== -1 ? `<layer ${arg.length} chars, equals the first layer: ${arg === layer}>` : arg)),
    itemsBefore: before.length, itemsAfter: after.length, turnItemsBefore: turnsB, turnItemsAfter: turnsA, promptsBefore: promptsB, promptsAfter: promptsA, duplicateIds: dup,
    closedPermissionCardsBefore: closed(before), closedPermissionCardsAfter: closed(after), kindsBefore: before.map((item) => item.kind), kindsAfter: after.map((item) => item.kind),
    journalTurnsBeforeResume: turnsBeforeStop, journalTurnsAfter: turnsInJournal(), lastJournalEventsBeforeResume: eventsBefore, systemPromptHasLayerLine: sysAfter.includes(layerLine ?? '\0'), systemPromptSameBytes: sysBefore === sysAfter,
    secondsResumeToComposer: +(tReady - tResume).toFixed(2), composerAfter: composer, journalFiles: readdirSync(sessionDir), frame,
    readyNote: 'host readiness is inferred (empty composer, journal files present, no open turn): a pty.send probe would be a fourth turn' });
} catch (error) {
  tl('run.error', String(error?.stack ?? error));
  say('run stopped: ' + error);
  results.runError = String(error?.message ?? error);
  save();
} finally {
  clearInterval(journalPoller); clearInterval(feedPoller); clearInterval(frameRecorder);
  try { tailJournal(); } catch { /* none */ }
  for (const rec of spawns) writeFileSync(join(out, `raw-spawn-${rec.n}.bin`), rec.out.map((chunk) => chunk.data).join(''), 'latin1');
  results.turnsSpent = turns;
  results.spawns = spawns.map((rec) => ({ n: rec.n, pid: rec.pid, command: rec.command, args: rec.args.map((arg) => (arg.length > 200 ? `<${arg.length} chars>` : arg)), exit: rec.exit, writes: rec.writes.length }));
  save();
  try { if (ref !== undefined && last()?.exit === null) await call('sessions.stop', { ref }); } catch (error) { tl('cleanup.error', String(error)); }
  await sleep(2000);
  try { socket.end(); await host.context.shutdown('live-end'); } catch (error) { tl('cleanup.error', String(error)); }
  say('done, turns spent ' + turns);
  process.exit(0);
}
