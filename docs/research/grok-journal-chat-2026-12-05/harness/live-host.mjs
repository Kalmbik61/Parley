// Live check of the Grok journal Chat (task T7, protocol: ../live-check.md part B).
// Starts the host of this branch (packages/host/dist) with a temporary PARLEY_HOME, creates one Grok session on the
// real CLI in an empty folder and runs scenarios L0..L9 against it through the host socket, the way the window does.
//
//   node live-host.mjs <outDir>
//
// Needs `pnpm --filter @parley/core --filter @parley/protocol --filter @parley/host build` first. Not part of the suites.
// LIVE_FROM=<outDir of an earlier run> continues that run: same PARLEY_HOME, same project, the saved session is resumed
// (`sessions.resume`); L0 and L2 are skipped, LIVE_TURNS_SPENT is the number of model turns the earlier run used.
// Hard rules of the run: at most 6 model turns; never Shift+Tab (ESC [ Z), Ctrl+O or a slash command: every write to the
// PTY goes through a guard that throws on them. The script pauses at gates; `touch <outDir>/ctl/<gate>.go` to go on,
// `touch <outDir>/ctl/abort` to stop and clean up.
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
// A folder never used before: Grok remembers a trusted folder by its path, and L0 needs the trust dialog.
const FROM = process.env.LIVE_FROM === undefined ? undefined : resolve(process.env.LIVE_FROM);
const project = FROM === undefined ? join(out, 'project-' + Date.now()) : JSON.parse(readFileSync(join(FROM, 'ref.json'), 'utf8')).projectPath;
if (FROM === undefined) {
  mkdirSync(project, { recursive: true });
  if (readdirSync(project).filter((name) => !(DRY && name === 'stub-idle')).length > 0) throw new Error('the project folder of the run must be empty: ' + project);
}
if (DRY) writeFileSync(join(project, 'stub-idle'), '');
const parleyHome = FROM === undefined ? join(out, 'ph') : join(FROM, 'ph');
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
const MAX_TURNS = 6;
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


// The session layer tells the agent to call Parley tools (get_map, report): Grok asks the human before each of them with an
// ordinary dialog, "Allow (Parley) <Tool>?". The host does not recognize that menu (decisions: terminal). The run answers it
// like a human in Terminal: Enter on the preselected "Yes" (once) only while the dialog on screen names a Parley tool. Never "Always allow".
let lastParley = { at: 0, fingerprint: '' };
const parleyHelper = setInterval(async () => {
  if (ref === undefined || generation === undefined || last() === undefined || last().exit !== null) return;
  try {
    const lines = (await screen()).map((line) => line.trimEnd());
    const title = lines.find((line) => /^\s*┃\s+›\s+Allow \(Parley\) [\w ]+\?\s*$/.test(line));
    if (title === undefined || !lines.some((line) => /^\s*┃\s+3 \(.\) Yes\s*$/.test(line))) return;
    const fingerprint = lines.filter((line) => line.includes('┃')).join('\n');
    if (fingerprint === lastParley.fingerprint && now() - lastParley.at < 5) return;
    await sleep(500);
    const again = (await screen()).map((line) => line.trimEnd()).filter((line) => line.includes('┃')).join('\n');
    if (again !== fingerprint) return;
    lastParley = { at: now(), fingerprint };
    // Enter takes the preselected "Yes". The digit `3` would do the same, but the host counts a digit typed outside a menu it
    // recognizes as an unsent draft (L4/L5 of run 5 stayed `busy` for that reason); Enter clears the host's draft counter.
    tl('parley-dialog.answered', { title: title.trim(), key: 'Enter' });
    human('\r');
  } catch { /* the screen may be gone */ }
}, 400);

const events = () => {
  try { return readFileSync(join(sessionDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
};
const updates = () => {
  try { return readFileSync(join(sessionDir, 'updates.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
};
const turnOpenInJournal = async () => { const e = events(); return e.filter((event) => event.type === 'turn_started').length > e.filter((event) => event.type === 'turn_ended').length; };
const turnsInJournal = () => events().filter((event) => event.type === 'turn_started').length;
const restarts = [];
/** Stop the TUI and resume the same conversation: the way out when Grok's own suggestion text keeps the composer "not empty". */
const restartSession = async (why) => {
  tl('restart', why);
  restarts.push({ t: +now().toFixed(1), why });
  const old = last();
  await call('sessions.stop', { ref });
  await until('the process exits', () => old.exit !== null, 30_000);
  await sleep(1500);
  await call('sessions.resume', { ref });
  await until('a new spawn', () => last() !== old, 30_000);
  await attach();
  await until('the composer after the restart', async () => grokComposer(await screen())?.empty === true, 60_000);
  await sleep(1500);
};
const suggestionOnScreen = async () => (await screen()).some((line) => line.includes('accept suggestion'));
const sendPrompt = async (text, why, timeoutMs = 90_000, recoverAfterMs = 10_000) => {
  if (/^\s*\//.test(text)) throw new Error('a slash command is forbidden');
  if (turns >= MAX_TURNS) throw new Error('turn budget exhausted, nothing sent: ' + why);
  const start = now();
  let tries = 0;
  let restarted = false;
  const result = await until('pty.send accepted', async () => {
    tries += 1;
    if (turns >= MAX_TURNS) throw new Error('turn budget exhausted, nothing sent: ' + why);
    const answer = await call('pty.send', { ref, text, submit: true });
    if (answer.submitted === true) { spendTurn(why); return answer; }
    if (answer.inserted === true) { spendTurn(why + ' (inserted, not submitted)'); return answer; }
    tl('send.refused', answer);
    if (!restarted && recoverAfterMs !== null && (now() - start) * 1000 > recoverAfterMs && await suggestionOnScreen()) {
      restarted = true;
      await restartSession(why + ': pty.send stayed busy for ' + Math.round(now() - start) + ' s with a suggestion in the composer');
    }
    return false;
  }, timeoutMs, 250);
  tl('send.result', { text, tries, result });
  return { result, tries, tStart: start, tDone: now(), restarted };
};
const turnClosed = (list) => list.some((item) => item.kind === 'turn');
const turnCount = async () => (await items()).filter((item) => item.kind === 'turn').length;
const record = (id, status, evidence) => { results[id] = { ...evidence, status }; save(); say(`${id}: ${status}`); };
const SKIP = new Set((process.env.LIVE_SKIP ?? '').split(',').filter(Boolean));
const guarded = async (id, body) => {
  if (SKIP.has(id)) { tl('skipped', id); return; }
  try { await body(); } catch (error) {
    const prior = results[id];
    record(id, 'fail', { ...(prior ?? {}), error: String(error?.message ?? error) });
    tl('scenario.error', { id, error: String(error?.stack ?? error) });
  }
};
try {
  // ---------------------------------------------------------------- L0 / L0b
  if (FROM === undefined) await guarded('L0', async () => {
    const tCreate = now();
    ({ ref } = await call('sessions.create', { projectPath: project, workId: null, provider: 'grok', label: 'Grok live check', task: '', parent: null }));
    tl('session', ref);
    writeFileSync(join(out, 'ref.json'), JSON.stringify(ref));
    await until('a spawn', () => spawns.length > 0, 30_000);
    const argv = last().args;
    const id = argv[argv.indexOf('--session-id') + 1];
    conversation = id;
    sessionDir = findSessionDir(id);
    if (DRY) {
      await until('the stub composer', async () => grokComposer(await screen())?.empty === true, 30_000);
      await attach();
      record('L0', 'not verified', { reason: 'dry run' });
      record('L0b', 'not verified', { reason: 'dry run', argv });
      writeFileSync(join(out, 'layer.txt'), argv[argv.indexOf('--rules') + 1] ?? '');
      return;
    }
    const menu = await until('the trust dialog', async () => { const lines = await screen(); return grokMenu(lines)?.kind === 'trust' ? { menu: grokMenu(lines), lines } : false; }, 25_000)
      .catch(async (error) => { tl('L0.no-dialog', String(error)); return undefined; });
    if (menu === undefined) {
      await attach();
      await shot('L0-no-dialog');
      record('L0', 'not verified', { reason: 'no trust dialog within 25 s (folder already trusted?)', frame: frameText(await screen()) });
      record('L0b', 'not verified', { reason: 'no dialog, argv only', argv: argv.map((arg, index) => (index === argv.indexOf('--rules') + 1 ? `<layer ${arg.length} chars>` : arg)) });
      writeFileSync(join(out, 'layer.txt'), argv[argv.indexOf('--rules') + 1] ?? '');
      await until('the composer', async () => grokComposer(await screen())?.empty === true, 60_000);
      return;
    }
    const tDialog = now();
    const dirDuring = existsSync(sessionDir);
    const filesDuring = { updates: existsSync(join(sessionDir, 'updates.jsonl')), events: existsSync(join(sessionDir, 'events.jsonl')) };
    const probe = await call('pty.send', { ref, text: '0', submit: true });
    const writesBeforeY = last().writes.map((write) => write.data);
    await sleep(3000);
    const frame = await shot('L0-trust-dialog');
    const feedDuring = await feed();
    const composerDuring = grokComposer(menu.lines);
    results.L0 = { status: 'running', secondsToDialog: +(tDialog - tCreate).toFixed(2), dialogKind: menu.menu.kind, menuOptions: menu.menu.options,
      conversationDirExistsDuringDialog: dirDuring, filesDuringDialog: filesDuring, composerDuringDialog: composerDuring ?? null,
      readySendProbe: probe, hostWritesBeforeY: writesBeforeY, feedItemsDuringDialog: feedDuring.items.length, feedDecisions: feedDuring.decisions,
      activityDuringDialog: activity.at(-1)?.state ?? null };
    save();
    results.L0b = { status: 'running' };
    // L0b needs the process of the dialog: take it before the human answers.
    const raw = last().out.map((chunk) => chunk.data).join('');
    const found = {
      'CSI > n u (kitty push)': raw.match(/\x1b\[>\d*u/g) ?? [],
      'CSI = n u (kitty set)': raw.match(/\x1b\[=[\d;]*u/g) ?? [],
      'CSI > 4 ; n m (modifyOtherKeys)': raw.match(/\x1b\[>4;\d*m/g) ?? [],
      'CSI ? u (kitty query)': raw.match(/\x1b\[\?u/g) ?? [],
      'CSI ? 2004 h (bracketed paste)': raw.match(/\x1b\[\?2004h/g) ?? [],
      'CSI ? 1004 h (focus events)': raw.match(/\x1b\[\?1004h/g) ?? [],
    };
    const rulesAt = argv.indexOf('--rules');
    const layer = rulesAt === -1 ? undefined : argv[rulesAt + 1];
    const layerLine = layer?.split('\n').map((line) => line.trim()).find((line) => line.length >= 20);
    results.L0b = { status: 'pending-y', argv: argv.map((arg, index) => (rulesAt !== -1 && index === rulesAt + 1 ? `<layer ${arg.length} chars>` : arg)),
      rulesAt, rulesArgFollowsFlag: rulesAt !== -1 && layer !== undefined, layerLength: layer?.length ?? 0, layerLine: layerLine ?? null,
      keyboardSequences: Object.fromEntries(Object.entries(found).map(([name, list]) => [name, list.map((seq) => JSON.stringify(seq))])), rawBytesAtDialog: raw.length,
      rawStartHex: Buffer.from(raw.slice(0, 200), 'latin1').toString('hex') };
    writeFileSync(join(out, 'layer.txt'), layer ?? '');
    save();
    // The human answers.
    await attach();
    const tY = now();
    human('y');
    const afterY = await until('the composer after y', async () => { const lines = await screen(); const c = grokComposer(lines); return c?.empty === true ? { lines } : false; }, 120_000);
    const tComposer = now();
    // Real Grok 1.0.97: events.jsonl appears at once, updates.jsonl only with the first turn. Record what exists, do not wait for both.
    await until('events.jsonl', () => existsSync(join(sessionDir, 'events.jsonl')), 30_000);
    const tFiles = now();
    await sleep(10_000);
    const filesIdle = { updates: existsSync(join(sessionDir, 'updates.jsonl')), events: existsSync(join(sessionDir, 'events.jsonl')), all: readdirSync(sessionDir) };
    await shot('L0-after-y');
    const rawAll = last().out.map((chunk) => chunk.data).join('');
    const scan = (text) => Object.fromEntries([['CSI > n u (kitty push)', /\x1b\[>\d*u/g], ['CSI = n u (kitty set)', /\x1b\[=[\d;]*u/g], ['CSI < n u (kitty pop)', /\x1b\[<\d*u/g],
      ['CSI > 4 ; n m (modifyOtherKeys)', /\x1b\[>4;\d*m/g], ['CSI ? u (kitty query)', /\x1b\[\?u/g], ['CSI ? 2004 h (bracketed paste)', /\x1b\[\?2004h/g],
      ['CSI ? 1004 h (focus events)', /\x1b\[\?1004h/g], ['CSI ? 1049 h (alt screen)', /\x1b\[\?1049h/g], ['CSI ? 1000 h (mouse)', /\x1b\[\?100[0-6]h/g]].map(([name, re]) => [name, (text.match(re) ?? []).map((seq) => JSON.stringify(seq))]));
    results.L0b.keyboardSequencesWholeStart = scan(rawAll);
    results.L0b.rawBytesWholeStart = rawAll.length;
    save();
    const sysPrompt = existsSync(join(sessionDir, 'system_prompt.txt')) ? readFileSync(join(sessionDir, 'system_prompt.txt'), 'utf8') : null;
    const dialogKindOk = results.L0.dialogKind === 'trust';
    const typedBeforeY = writesBeforeY.filter((data) => !/^\x1b\[[?>=<0-9;]*[a-zA-Z]$/.test(data));
    record('L0', dialogKindOk && typedBeforeY.length === 0 ? 'pass' : 'fail', { ...results.L0, writesBeforeYNonTerminalReplies: typedBeforeY,
      secondsYToComposer: +(tComposer - tY).toFixed(2), secondsStartToComposer: +(tComposer - tCreate).toFixed(2), secondsYToEventsJsonl: +(tFiles - tY).toFixed(2), filesTenSecondsAfterComposerReady: filesIdle,
      frameDuringDialog: frame, writesAfterY: writesSince(tY) });
    record('L0b', results.L0b.rulesArgFollowsFlag && layerLine !== undefined && sysPrompt !== null && sysPrompt.includes(layerLine) ? 'pass' : 'fail',
      { ...results.L0b, systemPromptExists: sysPrompt !== null, systemPromptBytes: sysPrompt?.length ?? null, systemPromptContainsLayerLine: sysPrompt?.includes(layerLine ?? '\0') ?? null });
    void afterY;
  });
  if (FROM === undefined) await gate('after-L0');


  // ---------------------------------------------------------------- R0: the continuation resumes the saved conversation
  if (FROM !== undefined) await guarded('L8a', async () => {
    ref = JSON.parse(readFileSync(join(FROM, 'ref.json'), 'utf8'));
    const earlier = JSON.parse(readFileSync(join(FROM, 'results.json'), 'utf8'));
    conversation = earlier.conversation;
    sessionDir = earlier.sessionDir;
    const layer = readFileSync(join(FROM, 'layer.txt'), 'utf8');
    writeFileSync(join(out, 'layer.txt'), layer);
    const layerLine = layer.split('\n').map((line) => line.trim()).find((line) => line.length >= 20);
    const lastFeed = readFileSync(join(FROM, 'timeline.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.kind === 'feed').at(-1);
    const idsBefore = lastFeed.data.items.map((item) => item.id);
    const sysFile = join(sessionDir, 'system_prompt.txt');
    const sysBefore = readFileSync(sysFile, 'utf8');
    const statBefore = statSync(sysFile);
    await sleep(3000);
    const autoStarted = spawns.length > 0;
    const tResume = now();
    if (!autoStarted) await call('sessions.resume', { ref });
    await until('a spawn', () => spawns.length > 0, 30_000);
    const argv = last().args;
    await attach();
    await until('the composer after resume', async () => grokComposer(await screen())?.empty === true, 120_000);
    const tReady = now();
    await sleep(3000);
    const ids = (await items()).map((item) => item.id ?? item.cardId);
    const resumeAt = argv.indexOf('--resume');
    const rulesAt = argv.indexOf('--rules');
    const sysAfter = readFileSync(sysFile, 'utf8');
    const keptAll = idsBefore.every((id, index) => ids[index] === id);
    record('L8a', resumeAt !== -1 && argv[resumeAt + 1] === conversation && rulesAt !== -1 && argv[rulesAt + 1] === layer && layerLine !== undefined && sysAfter.includes(layerLine) && keptAll
      && new Set(ids).size === ids.length ? 'pass' : 'fail', {
      note: 'resume of the conversation of the earlier run (host restart + sessions.resume)', hostResumedByItself: autoStarted,
      argv: argv.map((arg, index) => (index === rulesAt + 1 && rulesAt !== -1 ? `<layer ${arg.length} chars, equals the first layer: ${arg === layer}>` : arg)),
      systemPromptHasLayerLineBefore: sysBefore.includes(layerLine ?? '\0'), systemPromptHasLayerLineAfter: sysAfter.includes(layerLine ?? '\0'),
      systemPromptSameBytes: sysBefore === sysAfter, systemPromptMtimeBefore: statBefore.mtime.toISOString(), systemPromptMtimeAfter: statSync(sysFile).mtime.toISOString(),
      itemIdsBefore: idsBefore, itemIdsAfter: ids, earlierItemIdsKept: keptAll, duplicateIds: ids.length - new Set(ids).size, secondsResumeToComposer: +(tReady - tResume).toFixed(2),
      journalTurnsInFile: turnsInJournal(), frame: await shot('L8a-after-resume') });
  });
  if (FROM !== undefined) await gate('after-resume');

  // ---------------------------------------------------------------- L1
  let l1Done = false;
  const runL1 = async (id, sendTimeout) => {
    const text = 'Reply with exactly: LIVE-1';
    const tBefore = now();
    const turnsBefore = await turnCount();
    let sent;
    try { sent = await sendPrompt(text, id, sendTimeout); } catch (error) {
      const refused = tlAll('send.refused', tBefore);
      record(id, 'fail', { error: String(error.message), refusedSends: refused.length, distinctRefusals: [...new Set(refused.map((entry) => JSON.stringify(entry.data)))],
        updatesJsonlExists: existsSync(join(sessionDir, 'updates.jsonl')), eventsJsonlExists: existsSync(join(sessionDir, 'events.jsonl')), sessionDirFiles: readdirSync(sessionDir),
        activity: activity.at(-1)?.state ?? null, feedItems: (await items()).length, composer: grokComposer(await screen()) ?? null, writesToPty: writesSince(tBefore),
        frame: await shot(id + '-blocked') });
      return;
    }
    const writes = writesSince(sent.tStart);
    await until('the ' + id + ' turn in the feed', async () => {
      const current = await items();
      return find(current, 'prompt', (item) => item.text === text) && current.some((item) => item.kind === 'text' && /LIVE-1/.test(item.text ?? '')) && current.filter((item) => item.kind === 'turn').length > turnsBefore;
    }, 90_000);
    const tClosed = now();
    await sleep(1500);
    const final = await items();
    const prompts = final.filter((item) => item.kind === 'prompt' && item.text === text);
    const states = activity.filter((entry) => entry.t >= tBefore).map((entry) => entry.state);
    const feedPrompt = [...feedSeen.entries()].find(([, entry]) => entry.signature.includes(text));
    const ended = tlFind('journal.events', (d) => d.type === 'turn_ended', sent.tDone);
    const turnItem = final.filter((item) => item.kind === 'turn').at(-1);
    l1Done = sent.result.submitted === true && prompts.length === 1 && states.includes('working');
    record(id, l1Done ? 'pass' : 'fail', {
      sendResult: sent.result, sendTries: sent.tries, writesToPty: writes, itemKinds: final.map((item) => item.kind), promptsWithText: prompts.length,
      texts: final.filter((item) => item.kind === 'text').map((item) => item.text), activitySequence: states,
      secondsSendToPromptInFeed: feedPrompt === undefined ? null : +(feedPrompt[1].first - sent.tDone).toFixed(3),
      secondsTurnEndedToFeedClosed: ended === undefined || turnItem === undefined ? null : +(feedSeenFor(turnItem) - ended.t).toFixed(3),
      turnEndedJournal: events().filter((event) => event.type === 'turn_ended').at(-1), feedClosedAtSecondsAfterSend: +(tClosed - sent.tDone).toFixed(2),
      bytesNote: 'writesToPty lists every host write since the send began (paste, Enter, terminal replies)' });
  };
  await guarded(FROM === undefined ? 'L1' : 'L1b', () => runL1(FROM === undefined ? 'L1' : 'L1b', FROM === undefined ? 25_000 : 60_000));
  await gate('after-L1');

  // ---------------------------------------------------------------- L2
  if (FROM === undefined) await guarded('L2', async () => {
    const text = 'Reply with exactly: LIVE-2';
    await until('an empty composer before the human types', async () => grokComposer(await screen())?.empty === true, 30_000);
    const turnsBefore = await turnCount();
    const tStart = now();
    spendTurn('L2 (raw input)');
    human(text);
    await sleep(400);
    human('\r');
    const list = await until('the L2 turn in the feed', async () => {
      const current = await items();
      return find(current, 'prompt', (item) => item.text === text) && current.some((item) => item.kind === 'text' && /LIVE-2/.test(item.text ?? '')) && current.filter((item) => item.kind === 'turn').length > turnsBefore ? current : false;
    }, DRY ? 6000 : 90_000);
    await sleep(1500);
    const final = await items();
    const prompts = final.filter((item) => item.kind === 'prompt' && item.text === text);
    record('L2', prompts.length === 1 ? 'pass' : 'fail', { itemKinds: final.map((item) => item.kind), promptsWithText: prompts.length,
      writesToPty: writesSince(tStart), texts: final.filter((item) => item.kind === 'text').map((item) => item.text), turnItems: final.filter((item) => item.kind === 'turn').length,
      sendAcceptedAfter: 'checked by the first pty.send of L3 (see L3.sendTries)' });
    void list;
  });

  if (FROM === undefined) await gate('after-L2');
  // L1 could not run before the first turn made updates.jsonl: it is measured again now that a journal exists.
  if (FROM === undefined && !l1Done) await guarded('L1b', () => runL1('L1b', 60_000));

  // ---------------------------------------------------------------- L3
  await guarded('L3', async () => {
    const text = prompt('Call the ask_user_question tool once: question "Pick one", options Red and Blue. After my answer reply with exactly the chosen word.', 'ask me');
    const turnsBefore = await turnCount();
    const sent = await sendPrompt(text, 'L3');
    const card = await until('a pending question card', async () => find(await items(), 'question', (item) => item.state === 'pending'), 120_000, 100);
    const tCard = now();
    await sleep(800);
    const snap = await feed();
    const shown = find(snap.items, 'question', (item) => item.state === 'pending');
    const frame = await shot('L3-question');
    const question = shown.questions?.[0];
    const blue = question?.options?.find((option) => /blue/i.test(option.label));
    const decision = { kind: 'question', answers: { [question.question]: blue.label } };
    const tDecide = now();
    const decided = await call('feed.decide', { ref, cardId: shown.cardId, decision });
    const writes = writesSince(tDecide);
    const done = await until('the question card closes', async () => find(await items(), 'question', (item) => item.state === 'answered'), 20_000, 100);
    const tAnswered = now();
    const finished = await until('the L3 turn ends', async () => { const c = await items(); return c.filter((item) => item.kind === 'turn').length > turnsBefore ? c : false; }, 90_000);
    await sleep(1000);
    const final = await items();
    const receipt = updates().filter((entry) => entry.params?.update?.rawOutput?.UserAnswered !== undefined).map((entry) => entry.params.update.rawOutput.UserAnswered.answers);
    const lastText = final.filter((item) => item.kind === 'text').at(-1)?.text;
    record('L3', writes.length === 1 && writes[0].length === 1 && (DRY || /Blue/.test(lastText ?? '')) && done.state === 'answered' ? 'pass' : 'fail', {
      sendTries: sent.tries, sendResult: sent.result, cardQuestion: question?.question, cardOptions: question?.options?.map((option) => option.label), decisionsMode: snap.decisions,
      decideResult: decided, writesAfterDecide: writes, cardAnswers: done.answers, journalReceipt: receipt, finalText: lastText, frameAtQuestion: frame,
      secondsCardAppeared: +(tCard - sent.tDone).toFixed(2), secondsDecideToCardClosed: +(tAnswered - tDecide).toFixed(2) });
    void finished;
  });

  await gate('after-L3');

  // ---------------------------------------------------------------- L4
  await guarded('L4', async () => {
    const text = 'Run exactly this shell command and then reply with exactly DONE: curl -sI https://example.com';
    const before = events().length;
    const turnsBefore = await turnCount();
    const sent = await sendPrompt(text, 'L4');
    const outcome = await until('a permission card or the end of the turn', async () => {
      const current = await items();
      const card = find(current, 'permission', (item) => item.state === 'pending' && item.toolName !== 'use_tool');
      if (card) return { card };
      return current.filter((item) => item.kind === 'turn').length > turnsBefore ? { ended: true } : false;
    }, 120_000, 100);
    const journal = events().slice(before).filter((event) => /permission|phase_changed|turn_/.test(event.type));
    if (outcome.card === undefined) {
      record('L4', 'not verified', { reason: 'auto-allowed: no permission card appeared', permissionEvents: journal.filter((event) => /permission/.test(event.type)), sendTries: sent.tries });
      return;
    }
    await sleep(800);
    const snap = await feed();
    const card = find(snap.items, 'permission', (item) => item.state === 'pending' && item.toolName !== 'use_tool');
    const frame = await shot('L4-permission');
    const tDecide = now();
    const decided = await call('feed.decide', { ref, cardId: card.cardId, decision: { kind: 'permission', behavior: 'allow' } });
    const writes = writesSince(tDecide);
    // A card whose menu the host did not recognize is answered in Terminal: the run then types the key of "Yes" like a human.
    const fallbackKey = decided.awaitingConfirmation === true ? null : '3';
    if (fallbackKey !== null) human(fallbackKey);
    await until('the permission card closes', async () => !find(await items(), 'permission', (item) => item.state === 'pending' && item.toolName !== 'use_tool'), 20_000, 100);
    const tClosed = now();
    await until('the L4 turn ends', async () => (await turnCount()) > turnsBefore, 90_000);
    await sleep(1000);
    const resolved = events().slice(before).filter((event) => event.type === 'permission_resolved');
    const final = await items();
    record('L4', fallbackKey === null && writes.length === 1 && resolved.some((event) => /allow/.test(String(event.decision))) ? 'pass' : 'fail', {
      sendTries: sent.tries, cardOptions: card.permissionOptions?.map((option) => `${option.name} [${option.kind}]`), cardToolName: card.toolName, decisionsMode: snap.decisions,
      decideResult: decided, writesAfterDecide: writes, fallbackHumanKey: fallbackKey, allWritesUntilTurnEnd: writesSince(tDecide), cardStatesAfter: final.filter((item) => item.kind === 'permission').map((item) => ({ tool: item.toolName, state: item.state })),
      journalPermissionEvents: events().slice(before).filter((event) => /permission/.test(event.type)), frameAtPermission: frame, secondsDecideToCardClosed: +(tClosed - tDecide).toFixed(2),
      finalText: final.filter((item) => item.kind === 'text').at(-1)?.text });
  });

  await gate('after-L4');

  // ---------------------------------------------------------------- L5
  await guarded('L5', async () => {
    const text = 'Run exactly this shell command and then reply with exactly DONE: curl -sI https://example.org';
    const before = events().length;
    const turnsBefore = (await items()).filter((item) => item.kind === 'turn').length;
    const sent = await sendPrompt(text, 'L5');
    const outcome = await until('a permission card or the end of the turn', async () => {
      const current = await items();
      const card = find(current, 'permission', (item) => item.state === 'pending' && item.toolName !== 'use_tool');
      if (card) return { card };
      return current.filter((item) => item.kind === 'turn').length > turnsBefore ? { ended: true } : false;
    }, 120_000, 100);
    if (outcome.card === undefined) {
      record('L5', 'not verified', { reason: 'auto-allowed: no permission card appeared', permissionEvents: events().slice(before).filter((event) => /permission/.test(event.type)) });
      return;
    }
    await sleep(800);
    const snap = await feed();
    const card = find(snap.items, 'permission', (item) => item.state === 'pending' && item.toolName !== 'use_tool');
    const tDecide = now();
    const decided = await call('feed.decide', { ref, cardId: card.cardId, decision: { kind: 'permission', behavior: 'deny' } });
    const writes = writesSince(tDecide);
    const fallbackKey = decided.awaitingConfirmation === true ? null : '4';
    if (fallbackKey !== null) human(fallbackKey);
    await sleep(1000);
    const frameAfter = await shot('L5-1s-after-key');
    const resolvedAt = await until('permission_resolved', () => events().slice(before).find((event) => event.type === 'permission_resolved'), 5000, 100).catch(() => undefined);
    const closedWithin5 = await until('the card closes', async () => !find(await items(), 'permission', (item) => item.state === 'pending' && item.toolName !== 'use_tool'), 5000, 100).then(() => true, () => false);
    const tClosed = now();
    const endedBy30 = await until('the turn ends', async () => (await items()).filter((item) => item.kind === 'turn').length > turnsBefore, Math.max(1000, 30_000 - (now() - tDecide) * 1000), 200).then(() => true, () => false);
    let interrupt;
    if (!endedBy30) {
      const tInt = now();
      const result = await call('feed.interrupt', { ref });
      interrupt = { result, writes: writesSince(tInt) };
      await sleep(3000);
      interrupt.turnClosedAfter = (await items()).filter((item) => item.kind === 'turn').length > turnsBefore;
      interrupt.frame = await shot('L5-after-interrupt');
    }
    const final = await items();
    record('L5', 'measured', {
      note: 'measurement scenario: any outcome is a result', sendTries: sent.tries, cardOptions: card.permissionOptions?.map((option) => `${option.name} [${option.kind}]`), decisionsMode: snap.decisions,
      decideResult: decided, keyWritten: writes, fallbackHumanKey: fallbackKey, permissionResolvedJournal: events().slice(before).filter((event) => /permission/.test(event.type)),
      cardClosedWithin5s: closedWithin5, cardStatesAfter: final.filter((item) => item.kind === 'permission').map((item) => ({ tool: item.toolName, state: item.state, decision: item.decision })),
      secondsDecideToCardClosed: +(tClosed - tDecide).toFixed(2), turnEndedByItselfWithin30s: endedBy30, interrupt, frameOneSecondAfterKey: frameAfter,
      finalTexts: final.filter((item) => item.kind === 'text').slice(-2).map((item) => item.text), lastTurnItem: final.filter((item) => item.kind === 'turn').at(-1) });
    void resolvedAt;
  });

  await gate('after-L5');

  // ---------------------------------------------------------------- L6
  await guarded('L6', async () => {
    const turnsBefore = (await items()).filter((item) => item.kind === 'turn').length;
    const text = prompt('Count from 1 to 300, one number per line.', 'long work');
    const sent = await sendPrompt(text, 'L6');
    await until('the turn working in the feed', async () => { const c = await items(); return find(c, 'prompt', (item) => item.text === text) && activity.at(-1)?.state === 'working'; }, 60_000, 50);
    await sleep(1500);
    const tInt = now();
    const result = await call('feed.interrupt', { ref });
    const writes = writesSince(tInt);
    const closed = await until('the turn closes as interrupted', async () => { const c = await items(); const turn = c.filter((item) => item.kind === 'turn'); return turn.length > turnsBefore && turn.at(-1).interrupted === true ? turn.at(-1) : false; }, 30_000, 100);
    const tClosed = now();
    await sleep(2000);
    const lines = await screen();
    const composer = grokComposer(lines);
    const frame = await shot('L6-after-interrupt');
    record('L6', writes.length === 1 && writes[0] === '\x03' && closed.interrupted === true && composer?.empty === true ? 'pass' : 'fail', {
      sendTries: sent.tries, interruptResult: result, writesAfterInterrupt: writes, turnItem: closed, secondsInterruptToClosed: +(tClosed - tInt).toFixed(2),
      composerAfter: composer ?? null, activityAfter: activity.at(-1)?.state, journalEnded: events().filter((event) => event.type === 'turn_ended').at(-1), frameAfter: frame,
      readyNote: 'host readiness is not directly observable without a turn: inferred from an empty composer, no open turn and activity' });
  });

  await gate('after-L6');

  // ---------------------------------------------------------------- L7
  await guarded('L7', async () => {
    await until('an idle empty composer', async () => grokComposer(await screen())?.empty === true && !['working', 'blocked'].includes(activity.at(-1)?.state) && !(await turnOpenInJournal()), 30_000);
    const lines = Array.from({ length: 60 }, (_, index) => `paste line ${index + 1}`);
    human('\x1b[200~' + lines.join('\r') + '\x1b[201~');
    await sleep(1200);
    const screenLines = await screen();
    const framePaste = await shot('L7-after-paste');
    const composerPaste = grokComposer(screenLines) ?? null;
    const tCtrl = now();
    human('\x03');
    await sleep(700);
    const lines2 = await screen();
    const frameCtrl = await shot('L7-after-ctrl-c');
    const alive = (() => { try { process.kill(last().pid, 0); return true; } catch { return false; } })();
    record('L7', 'measured', { note: 'measurements, no pass or fail', pasteBytes: ('\x1b[200~' + lines.join('\r') + '\x1b[201~').length, composerAfterPaste: composerPaste,
      composerRowsOnScreen: screenLines.filter((line) => /[╭│╰]/.test(line)).length, framePaste, composerAfterCtrlC: grokComposer(lines2) ?? null,
      frameAfterCtrlC: frameCtrl, processAlive700msAfterCtrlC: alive, writesFromCtrlC: writesSince(tCtrl) });
  });

  // ---------------------------------------------------------------- L9
  await guarded('L9', async () => {
    await sleep(6000);
    const lines = await screen();
    const composer = grokComposer(lines) ?? null;
    const suggestion = lines.some((line) => line.includes('accept suggestion'));
    const before = await shot('L9-before-ctrl-c');
    const tCtrl = now();
    human('\x03');
    await sleep(500);
    const frameShort = await shot('L9-after-ctrl-c-500ms');
    await sleep(1500);
    const alive = (() => { try { process.kill(last().pid, 0); return true; } catch { return false; } })();
    const frameLong = last().exit === null ? await shot('L9-after-ctrl-c-2s') : null;
    record('L9', 'measured', { note: 'measurement: Ctrl+C on an idle composer', composerBefore: composer, suggestionOnScreenBefore: suggestion, frameBefore: before,
      processAlive2sAfter: alive, exit: last().exit, frameAt500ms: frameShort, frameAt2s: frameLong, writes: writesSince(tCtrl) });
  });

  // ---------------------------------------------------------------- L8
  await guarded('L8', async () => {
    const beforeItems = (await items()).map((item) => ({ id: item.id ?? item.cardId, kind: item.kind, text: typeof item.text === 'string' ? item.text.slice(0, 60) : undefined }));
    const sysFile = join(sessionDir, 'system_prompt.txt');
    const promptSystem = existsSync(sysFile) ? readFileSync(sysFile, 'utf8') : '';
    const stat = existsSync(sysFile) ? statSync(sysFile) : { mtime: new Date(0) };
    const turnsBeforeStop = turnsInJournal();
    const first = last();
    if (first.exit === null) { await call('sessions.stop', { ref }); await until('the first process exits', () => first.exit !== null, 30_000); }
    await sleep(1500);
    const afterStop = (await items()).length;
    const tResume = now();
    await call('sessions.resume', { ref });
    await until('a second spawn', () => spawns.length >= 2, 30_000);
    const second = last();
    const argv = second.args;
    await attach();
    await until('the composer after resume', async () => grokComposer(await screen())?.empty === true, 120_000);
    const tReady = now();
    await sleep(2500);
    const afterItems = (await items()).map((item) => ({ id: item.id ?? item.cardId, kind: item.kind, text: typeof item.text === 'string' ? item.text.slice(0, 60) : undefined }));
    const layer = readFileSync(join(out, 'layer.txt'), 'utf8');
    const layerLine = layer.split('\n').map((line) => line.trim()).find((line) => line.length >= 20);
    const sysAfter = existsSync(sysFile) ? readFileSync(sysFile, 'utf8') : '';
    const statAfter = existsSync(sysFile) ? statSync(sysFile) : { mtime: new Date(0) };
    const resumeAt = argv.indexOf('--resume');
    const rulesAt = argv.indexOf('--rules');
    const ids = afterItems.map((item) => item.id);
    const keptAll = beforeItems.every((item, index) => afterItems[index]?.id === item.id);
    const frame = await shot('L8-after-resume');
    record('L8', resumeAt !== -1 && argv[resumeAt + 1] === conversation && rulesAt !== -1 && argv[rulesAt + 1] === layer && layerLine !== undefined && sysAfter.includes(layerLine) && keptAll && new Set(ids).size === ids.length ? 'pass' : 'fail', {
      argv: argv.map((arg, index) => (index === rulesAt + 1 && rulesAt !== -1 ? `<layer ${arg.length} chars, equals the first layer: ${arg === layer}>` : arg)),
      systemPromptExists: existsSync(sysFile), systemPromptHasLayerLineBefore: promptSystem.includes(layerLine ?? '\0'), systemPromptHasLayerLineAfter: sysAfter.includes(layerLine ?? '\0'),
      systemPromptMtimeBefore: stat.mtime.toISOString(), systemPromptMtimeAfter: statAfter.mtime.toISOString(), systemPromptSameBytes: promptSystem === sysAfter,
      itemsBefore: beforeItems.length, itemsAfterStop: afterStop, itemsAfterResume: afterItems.length, earlierItemIdsKept: keptAll, duplicateIds: ids.length - new Set(ids).size,
      idsBefore: beforeItems.map((item) => item.id), idsAfter: ids, secondsResumeToComposer: +(tReady - tResume).toFixed(2), journalTurnsBeforeStop: turnsBeforeStop, journalTurnsAfter: turnsInJournal(),
      composerAfter: grokComposer(await screen()) ?? null, frame,
      readyNote: 'host readiness is inferred from an empty composer and a connected journal: a probe would cost a seventh turn' });
  });
} catch (error) {
  tl('run.error', String(error?.stack ?? error));
  say('run stopped: ' + error);
  results.runError = String(error?.message ?? error);
  save();
} finally {
  clearInterval(journalPoller); clearInterval(feedPoller); clearInterval(frameRecorder); clearInterval(parleyHelper);
  try { tailJournal(); } catch { /* none */ }
  for (const rec of spawns) writeFileSync(join(out, `raw-spawn-${rec.n}.bin`), rec.out.map((chunk) => chunk.data).join(''), 'latin1');
  results.restarts = restarts;
  results.turnsSpent = turns;
  results.turnsInJournal = sessionDir === undefined ? null : turnsInJournal();
  results.spawns = spawns.map((rec) => ({ n: rec.n, pid: rec.pid, command: rec.command, args: rec.args.map((arg) => (arg.length > 200 ? `<${arg.length} chars>` : arg)), exit: rec.exit, writes: rec.writes.length }));
  results.conversation = conversation;
  results.sessionDir = sessionDir;
  save();
  try { if (ref !== undefined && last()?.exit === null) await call('sessions.stop', { ref }); } catch (error) { tl('cleanup.error', String(error)); }
  await sleep(2000);
  try { socket.end(); await host.context.shutdown('live-end'); } catch (error) { tl('cleanup.error', String(error)); }
  say('done, turns spent ' + turns);
  process.exit(0);
}

// ---- small readers over the timeline (defined after use: function declarations hoist) -----------------------------------
function tlAll(kind, since = 0) {
  return readFileSync(timeline, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.kind === kind && entry.t >= since);
}
function tlFind(kind, test, since = 0) {
  for (const line of readFileSync(timeline, 'utf8').split('\n').filter(Boolean)) {
    const entry = JSON.parse(line);
    if (entry.kind === kind && entry.t >= since && test(entry.data)) return entry;
  }
}
function feedSeenFor(item) {
  const entry = feedSeen.get(item.id ?? item.cardId);
  return entry === undefined ? NaN : entry.first;
}
