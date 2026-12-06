// Second live re-check after T9 (protocol: ../live-check.md part E, scenarios E1-E4, at most 3 model turns).
// Starts the host of this branch (packages/host/dist) with a temporary PARLEY_HOME, creates one Grok session on the real CLI in an
// already trusted folder and drives it through the host socket the way the window does.
//   LIVE_PROJECT=<an already trusted folder> node live-recheck-e.mjs <outDir>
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
const parleyHome = join(out, 'ph');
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
const { grokMenu, grokComposer, grokTurnRunning } = await import(pathToFileURL(join(hostDir, 'dist/grok/native-screen.js')).href);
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
const MAX_TURNS = 3;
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
// ---- Part E: a ring of screens, so that every Ctrl+C has the frame before it ------------------------------------------------
const ring = [];
let quitSeen = null;
let ringBusy = false;
const ringTimer = setInterval(async () => {
  if (ref === undefined || last() === undefined || last().exit !== null || ringBusy) return;
  ringBusy = true;
  try {
    const lines = await screen();
    ring.push({ t: now(), lines });
    if (ring.length > 700) ring.shift();
    if (quitSeen === null && lines.some((line) => /press again to quit/i.test(line))) { quitSeen = { t: +now().toFixed(3), text: frameText(lines) }; tl('QUIT-ARMED', quitSeen); }
  } catch { /* gone */ } finally { ringBusy = false; }
}, 30);
const ctrlCs = (since, rec = last()) => rec.writes.filter((write) => write.data.includes('\x03') && write.t >= since).map((write) => {
  const before = [...ring].reverse().find((entry) => entry.t <= write.t);
  const composer = before === undefined ? null : (grokComposer(before.lines) ?? null);
  return { t: +write.t.toFixed(3), data: JSON.stringify(write.data), frameAgeMs: before === undefined ? null : Math.round((write.t - before.t) * 1000),
    composerBefore: composer, turnRunningBefore: before === undefined ? null : grokTurnRunning(before.lines), frameBefore: before === undefined ? null : frameText(before.lines) };
});
const trustFile = join(grokHome, 'trusted_folders.toml');
const trustBefore = existsSync(trustFile) ? readFileSync(trustFile, 'utf8') : '';
const turnCountNow = async () => (await items()).filter((item) => item.kind === 'turn').length;
const pendingPermissions = (list) => list.filter((item) => item.kind === 'permission' && item.state === 'pending');
const humanWrites = [];
const humanKey = (data, why) => { humanWrites.push({ t: +now().toFixed(3), data, why }); human(data); };
const checkQuit = (id) => { if (quitSeen !== null) { record(id, 'fail', { ...(results[id] ?? {}), quitArmed: quitSeen, error: '"press again to quit" appeared on screen' }); throw new Error('press again to quit appeared (' + id + '): stopping'); } };
const aliveNow = () => { try { process.kill(last().pid, 0); return true; } catch { return false; } };
const permEvents = (since) => events().slice(since).filter((event) => /permission/.test(event.type));
const textOf = (list, pattern) => list.some((item) => item.kind === 'text' && pattern.test(item.text ?? ''));

async function send(text, why, timeoutMs = 60_000) {
  if (/^\s*\//.test(text)) throw new Error('a slash command is forbidden');
  const start = now();
  const refusals = [];
  let tries = 0;
  for (;;) {
    if (turns >= MAX_TURNS) throw new Error('turn budget exhausted, nothing sent: ' + why);
    tries += 1;
    const tCall = now();
    const answer = await call('pty.send', { ref, text, submit: true });
    if (answer.submitted === true) { spendTurn(why); tl('send.result', { why, tries, answer }); return { answer, tries, tCall, tDone: now(), refusals, firstTry: tries === 1 }; }
    if (answer.inserted === true) { spendTurn(why + ' (inserted, not submitted)'); throw new Error('text inserted but not submitted: ' + JSON.stringify(answer)); }
    refusals.push({ t: +(tCall - start).toFixed(2), answer });
    tl('send.refused', answer);
    if (now() - start > timeoutMs / 1000) throw new Error(`pty.send refused ${tries} times in ${Math.round(now() - start)} s: ${JSON.stringify(refusals.at(-1).answer)}`);
    await sleep(250);
  }
}

/** Answers every pending permission card with feed.decide allow once (one key `3`). */
function dialogService() {
  const stop = { v: false };
  const log = [];
  const task = (async () => {
    const seen = new Set();
    while (!stop.v) {
      try {
        const snap = await feed();
        const card = pendingPermissions(snap.items).find((item) => !seen.has(item.cardId));
        if (card !== undefined) {
          seen.add(card.cardId);
          await sleep(800);
          const again = await feed();
          const shown = again.items.find((item) => item.cardId === card.cardId) ?? card;
          const entry = { cardId: shown.cardId, toolName: shown.toolName, options: shown.permissionOptions?.map((option) => `${option.name} [${option.kind}]`), decisionsMode: again.decisions, t: +now().toFixed(2) };
          const tDecide = now();
          try { entry.decideResult = await call('feed.decide', { ref, cardId: shown.cardId, decision: { kind: 'permission', behavior: 'allow' } }); } catch (error) { entry.decideError = String(error.message ?? error); }
          entry.writesAfterDecide = writesSince(tDecide);
          const closed = await until('card closes', async () => !pendingPermissions(await items()).some((item) => item.cardId === shown.cardId), 8000, 100).then(() => true, () => false);
          entry.closedWithin8s = closed;
          if (!closed) { entry.fallback = 'Enter on the preselected Yes after 8 s'; humanKey('\r', 'fallback: the card did not close'); }
          log.push(entry);
        }
      } catch (error) { tl('dialog.error', String(error)); }
      await sleep(100);
    }
  })();
  return { stop, log, done: async () => { stop.v = true; await task; } };
}
const guarded = async (id, body) => {
  try { await body(); } catch (error) { if (/press again to quit appeared/.test(String(error?.message))) throw error; record(id, 'fail', { ...(results[id] ?? {}), error: String(error?.message ?? error) }); tl('scenario.error', { id, error: String(error?.stack ?? error) }); }
};
const record = (id, status, evidence) => { results[id] = { ...evidence, status }; save(); say(`${id}: ${status}`); };
const userChunks = () => updates().filter((entry) => entry.params?.update?.sessionUpdate === 'user_message_chunk').map((entry) => ({ text: entry.params.update.content?.text, promptIndex: entry.params?._meta?.promptIndex ?? entry.params?.update?._meta?.promptIndex ?? null }));
const turnStarts = () => events().filter((event) => event.type === 'turn_started').map((event) => event.turn_number);

try {
  say('turn budget ' + MAX_TURNS + ', project ' + project);
  ({ ref } = await call('sessions.create', { projectPath: project, workId: null, provider: 'grok', label: 'Grok recheck 2', task: '', parent: null }));
  writeFileSync(join(out, 'ref.json'), JSON.stringify({ ...ref, projectPath: project }));
  await until('a spawn', () => spawns.length > 0, 30_000);
  const argv = last().args;
  conversation = argv[argv.indexOf('--session-id') + 1];
  sessionDir = findSessionDir(conversation);
  const rulesAt = argv.indexOf('--rules');
  writeFileSync(join(out, 'layer.txt'), rulesAt === -1 ? '' : argv[rulesAt + 1]);
  tl('session', { ref, conversation, sessionDir });
  await attach();
  await until('the composer or a trust dialog', async () => {
    const lines = await screen();
    if (grokMenu(lines)?.kind === 'trust') throw new Error('trust dialog on a folder that should be trusted: stopping without pressing y\n' + frameText(lines));
    return grokComposer(lines)?.empty === true;
  }, 90_000);
  await sleep(DRY ? 500 : 3000);

  // ------------------------------------------------------------------------------------------------------------- E1
  await guarded('E1', async () => {
    const text = prompt('Count from 1 to 300, one number per line.', 'E2E wait');
    const turnsBefore = await turnCountNow();
    const startsBefore = turnStarts().length;
    const eventsBefore = events().length;
    const service = dialogService();
    let sent;
    try { sent = await send(text, 'E1', 30_000); } catch (error) { await service.done(); throw error; }
    await until('turn_started in the journal', () => turnStarts().length > startsBefore, 20_000, 10);
    // The host reads the journal every 120 ms: feed.interrupt writes nothing before it has seen the turn (`working`).
    await until('the host sees the turn', () => activity.at(-1)?.state === 'working', 3000, 10).catch(() => tl('E1.no-working-yet', {}));
    const sinceStart = events().slice(eventsBefore).map((event) => event.type + (event.phase ? ':' + event.phase : ''));
    const tInt = now();
    const interrupt = await call('feed.interrupt', { ref });
    const retried = await sleep(400).then(async () => (ctrlCs(tInt).length === 0 && (await turnOpenInJournal()) ? (await call('feed.interrupt', { ref }), true) : false));
    const firstToken = events().slice(eventsBefore).some((event) => event.type === 'first_token');
    const feedClosed = await until('the feed closes the turn as interrupted', async () => { const turn = (await items()).filter((item) => item.kind === 'turn'); return turn.length > turnsBefore && turn.at(-1).interrupted === true ? turn.at(-1) : false; }, 5000, 50).catch(() => undefined);
    const tFeedClosed = now();
    const activityLeft = await until('activity leaves working', () => activity.filter((entry) => entry.t >= tInt).some((entry) => entry.state !== 'working'), Math.max(500, 5000 - (now() - tInt) * 1000), 50).then(() => true, () => false);
    await service.done();
    await sleep(Math.max(0, 5000 - (now() - tInt) * 1000));
    let lastCtrl = ctrlCs(tInt).at(-1)?.t ?? tInt;
    if (now() - lastCtrl < 3) await sleep((3 - (now() - lastCtrl)) * 1000 + 100);
    const cs = ctrlCs(tInt);
    const lines = await screen();
    const composer = grokComposer(lines) ?? null;
    const frame = await shot('E1-after');
    const restored = ring.filter((entry) => entry.t >= tInt && grokComposer(entry.lines)?.empty === false).length > 0;
    const footerQuit = lines.some((line) => /press again to quit/i.test(line));
    const second = cs.slice(1);
    const secondsOk = second.length <= 1 && second.every((c) => c.composerBefore?.empty === false);
    const alive = aliveNow();
    const finalItems = await items();
    record('E1', cs.length >= 1 && cs[0].data === JSON.stringify('\x03') && cs.length <= 2 && secondsOk && feedClosed !== undefined && activityLeft && composer?.empty === true && !footerQuit && alive && quitSeen === null ? 'pass' : 'fail', {
      sendAnswer: sent.answer, sendTries: sent.tries, firstTry: sent.firstTry, journalEventsBeforeInterrupt: sinceStart, firstTokenBeforeInterrupt: firstToken, interruptResult: interrupt, interruptCalledAgainBecauseNothingWasWritten: retried,
      ctrlCCount: cs.length, ctrlCs: cs, promptRestoredIntoComposerSeen: restored, secondsInterruptToFeedClosed: feedClosed === undefined ? null : +(tFeedClosed - tInt).toFixed(2), turnItem: feedClosed ?? null,
      activityLeftWorkingWithin5s: activityLeft, activityAfter: activity.at(-1)?.state, composerAfter: composer, footerHasPressAgainToQuit: footerQuit, processAlive: alive, quitArmedEver: quitSeen,
      journalTail: events().slice(eventsBefore).filter((event) => /turn_|phase_changed|first_token/.test(event.type)).map((event) => event.type + (event.phase ? ':' + event.phase : '') + (event.outcome ? ':' + event.outcome : '')),
      itemKinds: finalItems.map((item) => item.kind), decisions: (await feed()).decisions, frameAfter: frame, dialogCards: service.log });
    checkQuit('E1');
  });
  checkQuit('E1');

  // ------------------------------------------------------------------------------------------------------------- E2
  await guarded('E2', async () => {
    const text = prompt('Reply with exactly: RE-3', 'E2E two RE-3');
    const turnsBefore = await turnCountNow();
    const eventsBefore = events().length;
    const service = dialogService();
    let sent;
    try { sent = await send(text, 'E2', 30_000); } catch (error) { await service.done(); throw error; }
    const closed = await until('the E2 turn closes', async () => (await turnCountNow()) > turnsBefore, DRY ? 15_000 : 240_000, 100).then(() => true, () => false);
    await sleep(1500);
    await service.done();
    const final = await items();
    const turnItems = final.filter((item) => item.kind === 'turn');
    const prompts = final.filter((item) => item.kind === 'prompt' && item.text === text);
    const chunks = userChunks();
    record('E2', sent.firstTry && sent.answer.submitted === true && prompts.length === 1 && textOf(final, /RE-3/) && closed && turnItems.length === turnsBefore + 1 && turnItems.at(-1).interrupted !== true && turnItems.at(-2)?.interrupted === true && quitSeen === null ? 'pass' : 'fail', {
      sendAnswer: sent.answer, sendTries: sent.tries, firstTry: sent.firstTry, refusals: sent.refusals, promptsWithText: prompts.length, texts: final.filter((item) => item.kind === 'text').map((item) => item.text),
      turnItemsBefore: turnsBefore, turnItemsAfter: turnItems.length, turnItems: turnItems.map((item) => ({ interrupted: item.interrupted ?? false })), userMessageChunks: chunks, turnStartedNumbers: turnStarts(),
      journalTail: events().slice(eventsBefore).filter((event) => /turn_/.test(event.type)).map((event) => event.type + (event.outcome ? ':' + event.outcome : '') + (event.turn_number !== undefined ? '#' + event.turn_number : '')),
      dialogCards: service.log, ctrlCsSinceSend: ctrlCs(sent.tCall), journalPermissionEvents: permEvents(eventsBefore), itemKinds: final.map((item) => item.kind) });
    checkQuit('E2');
  });

  // ------------------------------------------------------------------------------------------------------------- E3
  await guarded('E3', async () => {
    const text = prompt('Count from 1 to 300, one number per line.', 'E2E wait');
    const turnsBefore = await turnCountNow();
    const eventsBefore = events().length;
    const updatesBefore = updates().length;
    const service = dialogService();
    let sent;
    try { sent = await send(text, 'E3', 30_000); } catch (error) { await service.done(); throw error; }
    const streaming = await until('streaming_text or the first text record', async () => {
      const list = await items();
      if (pendingPermissions(list).length > 0) return false;
      return events().slice(eventsBefore).some((event) => event.type === 'phase_changed' && event.phase === 'streaming_text') || updates().slice(updatesBefore).some((entry) => entry.params?.update?.sessionUpdate === 'agent_message_chunk');
    }, DRY ? 15_000 : 150_000, 20).then(() => true, () => false);
    await service.done();
    if (!streaming) { record('E3', 'fail', { error: 'no streaming_text within the wait; nothing interrupted', frame: await shot('E3-no-stream'), dialogCards: service.log, journalTail: events().slice(eventsBefore).map((event) => event.type + (event.phase ? ':' + event.phase : '')) }); return; }
    const sinceStart = events().slice(eventsBefore).map((event) => event.type + (event.phase ? ':' + event.phase : ''));
    const tInt = now();
    const interrupt = await call('feed.interrupt', { ref });
    const feedClosed = await until('the feed closes the turn as interrupted', async () => { const turn = (await items()).filter((item) => item.kind === 'turn'); return turn.length > turnsBefore && turn.at(-1).interrupted === true ? turn.at(-1) : false; }, 15_000, 50).catch(() => undefined);
    const tFeedClosed = now();
    await sleep(3000);
    const cs = ctrlCs(tInt);
    const lines = await screen();
    const composer = grokComposer(lines) ?? null;
    const frame = await shot('E3-3s-after');
    const ended = events().slice(eventsBefore).filter((event) => event.type === 'turn_ended').at(-1);
    const alive = aliveNow();
    record('E3', cs.length === 1 && cs[0].data === JSON.stringify('\x03') && ended !== undefined && feedClosed !== undefined && alive && quitSeen === null ? 'pass' : 'fail', {
      sendAnswer: sent.answer, sendTries: sent.tries, firstTry: sent.firstTry, journalEventsBeforeInterrupt: sinceStart, interruptResult: interrupt, ctrlCCount: cs.length, ctrlCs: cs,
      secondCtrlCWritten: cs.length > 1, journalTurnEnded: ended ?? null, secondsInterruptToFeedClosed: feedClosed === undefined ? null : +(tFeedClosed - tInt).toFixed(2), turnItem: feedClosed ?? null,
      processAlive: alive, composerAfter3s: composer, footerHasPressAgainToQuit: lines.some((line) => /press again to quit/i.test(line)), turnRunningOnScreen: grokTurnRunning(lines), frameAfter3s: frame,
      dialogCards: service.log, quitArmedEver: quitSeen });
    checkQuit('E3');
  });

  // ------------------------------------------------------------------------------------------------------------- E4
  await guarded('E4', async () => {
    const beforeList = await items();
    const beforeIds = beforeList.map((item) => item.id ?? item.cardId);
    const sysFile = join(sessionDir, 'system_prompt.txt');
    const sysBefore = existsSync(sysFile) ? readFileSync(sysFile, 'utf8') : '';
    const turnsBeforeStop = turnsInJournal();
    const composerBeforeStop = grokComposer(await screen()) ?? null;
    const first = last();
    if (first.exit === null) { await call('sessions.stop', { ref }); await until('the process exits', () => first.exit !== null, 30_000); }
    await sleep(1500);
    const tResume = now();
    await call('sessions.resume', { ref });
    await until('a second spawn', () => last() !== first, 30_000);
    const argv = last().args;
    await attach();
    const composerFound = await until('the composer after resume', async () => grokComposer(await screen())?.empty === true, 60_000).then(() => true, () => false);
    const tReady = now();
    await sleep(2500);
    const lines = await screen();
    const afterList = await items();
    const afterIds = afterList.map((item) => item.id ?? item.cardId);
    const layer = readFileSync(join(out, 'layer.txt'), 'utf8');
    const layerLine = layer.split('\n').map((line) => line.trim()).find((line) => line.length >= 20);
    const sysAfter = existsSync(sysFile) ? readFileSync(sysFile, 'utf8') : '';
    const resumeAt = argv.indexOf('--resume');
    const rulesAt2 = argv.indexOf('--rules');
    const turnsB = beforeList.filter((item) => item.kind === 'turn');
    const turnsA = afterList.filter((item) => item.kind === 'turn');
    const promptsB = beforeList.filter((item) => item.kind === 'prompt').map((item) => item.text);
    const promptsA = afterList.filter((item) => item.kind === 'prompt').map((item) => item.text);
    const dup = afterIds.length - new Set(afterIds).size;
    const composer = grokComposer(lines) ?? null;
    const running = grokTurnRunning(lines);
    const frame = await shot('E4-after-resume');
    const interruptedA = turnsA.filter((item) => item.interrupted === true).length;
    record('E4', resumeAt !== -1 && argv[resumeAt + 1] === conversation && rulesAt2 !== -1 && argv[rulesAt2 + 1] === layer && sysAfter.includes(layerLine ?? '\0') && dup === 0 && promptsA.length === 3 && turnsA.length === 3
      && interruptedA === 2 && composer?.empty === true && running === false ? 'pass' : 'fail', {
      argv: argv.map((arg, index) => (index === rulesAt2 + 1 && rulesAt2 !== -1 ? `<layer ${arg.length} chars, equals the first layer: ${arg === layer}>` : arg)),
      itemsBefore: beforeList.length, itemsAfter: afterList.length, turnItemsBefore: turnsB.map((item) => ({ interrupted: item.interrupted ?? false })), turnItemsAfter: turnsA.map((item) => ({ interrupted: item.interrupted ?? false })),
      promptsBefore: promptsB, promptsAfter: promptsA, duplicateIds: dup, closedPermissionCardsBefore: beforeList.filter((item) => item.kind === 'permission' && item.state !== 'pending').length,
      closedPermissionCardsAfter: afterList.filter((item) => item.kind === 'permission' && item.state !== 'pending').length, journalTurnsBeforeStop: turnsBeforeStop, journalTurnsAfter: turnsInJournal(),
      composerBeforeStop, composerFoundEmptyWithin60s: composerFound, composerAfter: composer, grokTurnRunningAfter: running, screenHasDialogBar: lines.some((line) => /^\s{0,3}┃/.test(line)),
      systemPromptHasLayerLine: sysAfter.includes(layerLine ?? '\0'), systemPromptSameBytes: sysBefore === sysAfter, secondsResumeToComposer: +(tReady - tResume).toFixed(2), frame,
      readyNote: 'host readiness is inferred (composer empty, journal present, no turn running): a pty.send probe would be a fourth turn' });
  });
} catch (error) {
  tl('run.error', String(error?.stack ?? error));
  say('run stopped: ' + error);
  results.runError = String(error?.message ?? error);
  save();
} finally {
  clearInterval(journalPoller); clearInterval(feedPoller); clearInterval(frameRecorder); clearInterval(ringTimer);
  try { tailJournal(); } catch { /* none */ }
  for (const rec of spawns) writeFileSync(join(out, `raw-spawn-${rec.n}.bin`), rec.out.map((chunk) => chunk.data).join(''), 'latin1');
  results.turnsSpent = turns;
  results.quitArmed = quitSeen;
  results.turnsInJournal = sessionDir === undefined ? null : turnsInJournal();
  results.trustedFoldersUnchanged = (existsSync(trustFile) ? readFileSync(trustFile, 'utf8') : '') === trustBefore;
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

function tlAll(kind, since = 0) {
  return readFileSync(timeline, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.kind === kind && entry.t >= since);
}
