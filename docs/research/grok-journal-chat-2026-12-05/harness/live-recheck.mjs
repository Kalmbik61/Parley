// Live re-check after T8 (protocol: ../live-check.md part D, scenarios D1-D4, at most 3 model turns).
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
// ---- Part D (re-check after T8) ------------------------------------------------------------------------------------------
const trustFile = join(grokHome, 'trusted_folders.toml');
const trustBefore = existsSync(trustFile) ? readFileSync(trustFile, 'utf8') : '';
const turnCountNow = async () => (await items()).filter((item) => item.kind === 'turn').length;
const pendingPermissions = (list) => list.filter((item) => item.kind === 'permission' && item.state === 'pending');
const humanWrites = [];
const humanKey = (data, why) => { humanWrites.push({ t: +now().toFixed(3), data, why }); human(data); };

/** pty.send until accepted. The budget is checked before every call; a refused call spends nothing. */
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

/** Answers every pending permission card with feed.decide allow once (one key), or, for the first one, as a human in Terminal. */
function dialogService({ humanFirst = false } = {}) {
  const stop = { v: false };
  const log = [];
  let humanDone = !humanFirst;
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
          const frame = frameText(await screen());
          const entry = { cardId: shown.cardId, toolName: shown.toolName, title: shown.title, options: shown.permissionOptions?.map((option) => `${option.name} [${option.kind}]`),
            decisionsMode: again.decisions, cardJson: JSON.stringify(shown).slice(0, 600), frame, t: +now().toFixed(2) };
          const tDecide = now();
          if (!humanDone) {
            humanDone = true;
            entry.answeredBy = 'human raw key 3 through pty.input';
            humanKey('3', 'D2 first MCP dialog');
          } else {
            entry.answeredBy = 'feed.decide allow';
            try { entry.decideResult = await call('feed.decide', { ref, cardId: shown.cardId, decision: { kind: 'permission', behavior: 'allow' } }); } catch (error) { entry.decideError = String(error.message ?? error); }
            entry.writesAfterDecide = writesSince(tDecide);
          }
          const closed = await until('card closes', async () => { const s = await items(); return !pendingPermissions(s).some((item) => item.cardId === shown.cardId); }, 8000, 100).then(() => true, () => false);
          entry.closedWithin8s = closed;
          entry.secondsDecideToClosed = closed ? +(now() - tDecide).toFixed(2) : null;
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
  try { await body(); } catch (error) { record(id, 'fail', { ...(results[id] ?? {}), error: String(error?.message ?? error) }); tl('scenario.error', { id, error: String(error?.stack ?? error) }); }
};
const record = (id, status, evidence) => { results[id] = { ...evidence, status }; save(); say(`${id}: ${status}`); };
const textOf = (list, pattern) => list.some((item) => item.kind === 'text' && pattern.test(item.text ?? ''));
const permEvents = (since) => events().slice(since).filter((event) => /permission/.test(event.type));
const aliveNow = () => { try { process.kill(last().pid, 0); return true; } catch { return false; } };
const sampleScreens = async (ms) => {
  const samples = [];
  const end = performance.now() + ms;
  while (performance.now() < end) {
    try {
      const lines = await screen();
      samples.push({ t: +now().toFixed(3), suggestion: lines.some((line) => line.includes('accept suggestion')), footer: lines.filter((line) => line.trim() !== '').at(-1)?.trim(), composer: grokComposer(lines) ?? null, text: frameText(lines) });
    } catch { /* gone */ }
    await sleep(40);
  }
  return samples;
};
const closedCards = (list) => list.filter((item) => item.kind === 'permission' && item.state !== 'pending').length;

try {
  say('turn budget ' + MAX_TURNS + ', project ' + project);
  ({ ref } = await call('sessions.create', { projectPath: project, workId: null, provider: 'grok', label: 'Grok recheck', task: '', parent: null }));
  writeFileSync(join(out, 'ref.json'), JSON.stringify({ ...ref, projectPath: project }));
  await until('a spawn', () => spawns.length > 0, 30_000);
  const argv = last().args;
  conversation = argv[argv.indexOf('--session-id') + 1];
  sessionDir = findSessionDir(conversation);
  const rulesAt = argv.indexOf('--rules');
  writeFileSync(join(out, 'layer.txt'), rulesAt === -1 ? '' : argv[rulesAt + 1]);
  tl('session', { ref, conversation, sessionDir });
  await attach();
  const tCreate = now();
  const bootFrame = await until('the composer or a trust dialog', async () => {
    const lines = await screen();
    if (grokMenu(lines)?.kind === 'trust') throw new Error('trust dialog on a folder that should be trusted: stopping without pressing y\n' + frameText(lines));
    return grokComposer(lines)?.empty === true ? frameText(lines) : false;
  }, 90_000);
  const tComposer = now();
  await sleep(DRY ? 500 : 3000);
  const filesAtComposer = existsSync(sessionDir) ? readdirSync(sessionDir) : null;

  // ------------------------------------------------------------------------------------------------------------- D1
  const d1 = await (async () => {
    const text = prompt('Reply with exactly: RE-1', 'E2E mcp RE-1');
    const eventsBefore = events().length;
    const turnsBefore = await turnCountNow();
    const service = dialogService();
    let sent;
    try { sent = await send(text, 'D1'); } catch (error) { await service.done(); record('D1', 'fail', { error: String(error.message), filesAtComposer, frame: bootFrame, refusals: tlAll('send.refused', tComposer).length }); return false; }
    const tSent = sent.tDone;
    const closed = await until('the D1 turn closes', async () => (await turnCountNow()) > turnsBefore, DRY ? 15_000 : 240_000, 100).then(() => true, () => false);
    await sleep(1200);
    await service.done();
    const final = await items();
    const prompts = final.filter((item) => item.kind === 'prompt' && item.text === text);
    const pe = permEvents(eventsBefore);
    const requested = pe.filter((event) => event.type === 'permission_requested').length;
    const resolvedAllow = pe.filter((event) => event.type === 'permission_resolved' && event.decision === 'allow').length;
    const cards = service.log;
    const cardsOk = cards.length > 0 && cards.every((card) => card.decisionsMode === 'window' && (card.options?.length ?? 0) > 0 && card.answeredBy === 'feed.decide allow'
      && card.writesAfterDecide?.length === 1 && card.writesAfterDecide[0] === '3' && card.closedWithin8s && card.fallback === undefined);
    const base = sent.firstTry && sent.answer.submitted === true && prompts.length === 1 && textOf(final, /RE-1/) && closed;
    record('D1', base && cardsOk && humanWrites.length === 0 ? 'pass' : cards.length === 0 && base ? 'partly verified (no MCP dialog came in the turn)' : 'fail', {
      filesAtComposer, secondsCreateToComposer: +(tComposer - tCreate).toFixed(2), sendAnswer: sent.answer, sendTries: sent.tries, firstTry: sent.firstTry, refusals: sent.refusals,
      promptsWithText: prompts.length, texts: final.filter((item) => item.kind === 'text').map((item) => item.text), turnClosed: closed, itemKinds: final.map((item) => item.kind),
      dialogCards: cards, permissionRequestedInJournal: requested, permissionResolvedAllowInJournal: resolvedAllow, humanWritesDuringD1: humanWrites.slice(),
      sessionDirFilesAfter: readdirSync(sessionDir), writesToPtySinceSend: writesSince(tSent), journalPermissionEvents: pe });
    return true;
  })();

  // ------------------------------------------------------------------------------------------------------------- D2
  const d2 = await (async () => {
    const text = prompt('Reply with exactly: RE-2', 'E2E two RE-2');
    const tWait = now();
    const seenSuggestion = await until('the suggestion', async () => (await screen()).some((line) => line.includes('accept suggestion')), DRY ? 1500 : 10_000, 100).then(() => true, () => false);
    const secondsToSuggestion = seenSuggestion ? +(now() - tWait).toFixed(2) : null;
    const preLines = await screen();
    const suggestionAtSend = preLines.some((line) => line.includes('accept suggestion'));
    const preFrame = frameText(preLines);
    const preComposer = grokComposer(preLines) ?? null;
    const eventsBefore = events().length;
    const turnsBefore = await turnCountNow();
    const humanBefore = humanWrites.length;
    const service = dialogService({ humanFirst: true });
    const sampler = sampleScreens(1500);
    let sent;
    try { sent = await send(text, 'D2'); } catch (error) { await service.done(); await sampler; record('D2', 'fail', { error: String(error.message), suggestionAtSend, preFrame, preComposer }); return false; }
    const samples = await sampler;
    await until('the D2 turn closes', async () => (await turnCountNow()) > turnsBefore, DRY ? 15_000 : 240_000, 100).catch((error) => tl('D2.timeout', String(error)));
    await sleep(1200);
    await service.done();
    const final = await items();
    const chunks = updates().filter((entry) => entry.params?.update?.sessionUpdate === 'user_message_chunk').map((entry) => entry.params.update.content?.text);
    const withPaste = samples.filter((sample) => sample.t >= sent.tCall).slice(0, 6);
    const distinct = [...new Map(samples.filter((sample) => sample.t >= sent.tCall - 0.05).map((sample) => [sample.text, sample])).values()].slice(0, 5);
    record('D2', sent.answer.submitted === true && chunks.at(-1) === text ? 'pass' : 'fail', {
      suggestionObservedWithin10s: seenSuggestion, secondsToSuggestion, suggestionOnScreenAtSend: suggestionAtSend, composerBeforeSend: preComposer, frameBeforeSend: preFrame,
      sendAnswer: sent.answer, sendTries: sent.tries, firstTry: sent.firstTry, refusals: sent.refusals, userMessageChunks: chunks, lastChunkEqualsSentText: chunks.at(-1) === text,
      sampledFramesAroundSend: distinct.map((sample) => ({ t: sample.t, suggestion: sample.suggestion, footer: sample.footer, composer: sample.composer, text: sample.text })),
      suggestionInFirstSamplesAfterCall: withPaste.map((sample) => ({ t: sample.t, suggestion: sample.suggestion })),
      dialogCards: service.log, humanWritesDuringD2: humanWrites.slice(humanBefore), texts: final.filter((item) => item.kind === 'text').map((item) => item.text),
      journalPermissionEvents: permEvents(eventsBefore), writesToPtySinceSend: writesSince(sent.tCall) });
    return true;
  })();

  // ------------------------------------------------------------------------------------------------------------- D3
  await guarded('D3', async () => {
    const text = prompt('Count from 1 to 300, one number per line.', 'E2E wait');
    const turnsBefore = await turnCountNow();
    const eventsBefore = events().length;
    const service = dialogService();
    let sent;
    try { sent = await send(text, 'D3', 30_000); } catch (error) { await service.done(); record('D3', 'fail', { error: String(error.message), frame: frameText(await screen()), composer: grokComposer(await screen()) ?? null, refusals: tlAll('send.refused', 0).length }); return; }
    await until('the turn working with no dialog open', async () => {
      const list = await items();
      return find(list, 'prompt', (item) => item.text === text) && activity.at(-1)?.state === 'working' && pendingPermissions(list).length === 0 && await turnOpenInJournal();
    }, 120_000, 50);
    await sleep(1500);
    const stillOpen = await turnOpenInJournal();
    await service.done();
    const tInt = now();
    const first = await call('feed.interrupt', { ref });
    await sleep(200);
    const second = await call('feed.interrupt', { ref });
    const writes = writesSince(tInt);
    const closed = await until('the turn closes interrupted', async () => { const turn = (await items()).filter((item) => item.kind === 'turn'); return turn.length > turnsBefore && turn.at(-1).interrupted === true ? turn.at(-1) : false; }, 30_000, 100).catch(() => undefined);
    const tClosed = now();
    await sleep(3000);
    const lines = await screen();
    const composer = grokComposer(lines) ?? null;
    const alive = aliveNow();
    const frame = await shot('D3-3s-after-interrupt');
    const ctrlC = writes.filter((data) => data === '\x03').length;
    record('D3', sent.firstTry && ctrlC === 1 && closed !== undefined && alive && composer?.empty === true ? 'pass' : 'fail', {
      sendAnswer: sent.answer, sendTries: sent.tries, firstTry: sent.firstTry, refusals: sent.refusals, turnWasOpenAtInterrupt: stillOpen, dialogCardsBeforeInterrupt: service.log,
      interrupt1: first, interrupt2: second, writesSinceInterrupt: writes, ctrlCCount: ctrlC, turnItem: closed ?? null, secondsInterruptToClosed: closed === undefined ? null : +(tClosed - tInt).toFixed(2),
      processAlive3sAfter: alive, composerAfter3s: composer, frameAfter3s: frame, journalEnded: events().filter((event) => event.type === 'turn_ended').at(-1), journalPermissionEvents: permEvents(eventsBefore) });
  });

  // ------------------------------------------------------------------------------------------------------------- D4
  await guarded('D4', async () => {
    await until('an idle empty composer', async () => grokComposer(await screen())?.empty === true && !(await turnOpenInJournal()), 30_000);
    const beforeList = await items();
    const beforeIds = beforeList.map((item) => item.id ?? item.cardId);
    const sysFile = join(sessionDir, 'system_prompt.txt');
    const sysBefore = existsSync(sysFile) ? readFileSync(sysFile, 'utf8') : '';
    const turnsBeforeStop = turnsInJournal();
    const first = last();
    if (first.exit === null) { await call('sessions.stop', { ref }); await until('the process exits', () => first.exit !== null, 30_000); }
    await sleep(1500);
    const tResume = now();
    await call('sessions.resume', { ref });
    await until('a second spawn', () => last() !== first, 30_000);
    const argv = last().args;
    await attach();
    await until('the composer after resume', async () => grokComposer(await screen())?.empty === true, 120_000);
    const tReady = now();
    await sleep(2500);
    const afterList = await items();
    const afterIds = afterList.map((item) => item.id ?? item.cardId);
    const layer = readFileSync(join(out, 'layer.txt'), 'utf8');
    const layerLine = layer.split('\n').map((line) => line.trim()).find((line) => line.length >= 20);
    const sysAfter = existsSync(sysFile) ? readFileSync(sysFile, 'utf8') : '';
    const resumeAt = argv.indexOf('--resume');
    const rulesAt2 = argv.indexOf('--rules');
    const turnsBefore = beforeList.filter((item) => item.kind === 'turn').length;
    const turnsAfter = afterList.filter((item) => item.kind === 'turn').length;
    const promptsBefore = beforeList.filter((item) => item.kind === 'prompt').map((item) => item.text);
    const promptsAfter = afterList.filter((item) => item.kind === 'prompt').map((item) => item.text);
    const dup = afterIds.length - new Set(afterIds).size;
    const frame = await shot('D4-after-resume');
    record('D4', resumeAt !== -1 && argv[resumeAt + 1] === conversation && rulesAt2 !== -1 && argv[rulesAt2 + 1] === layer && sysAfter.includes(layerLine ?? '\0') && dup === 0
      && turnsAfter === turnsBefore && JSON.stringify(promptsAfter) === JSON.stringify(promptsBefore) && turnsInJournal() === turnsBeforeStop ? 'pass' : 'fail', {
      argv: argv.map((arg, index) => (index === rulesAt2 + 1 && rulesAt2 !== -1 ? `<layer ${arg.length} chars, equals the first layer: ${arg === layer}>` : arg)),
      itemsBefore: beforeList.length, itemsAfter: afterList.length, turnItemsBefore: turnsBefore, turnItemsAfter: turnsAfter, promptsBefore, promptsAfter, duplicateIds: dup,
      closedPermissionCardsBefore: closedCards(beforeList), closedPermissionCardsAfter: closedCards(afterList), idsBefore: beforeIds, idsAfter: afterIds,
      journalTurnsBeforeStop: turnsBeforeStop, journalTurnsAfter: turnsInJournal(), systemPromptHasLayerLine: sysAfter.includes(layerLine ?? '\0'), systemPromptSameBytes: sysBefore === sysAfter,
      secondsResumeToComposer: +(tReady - tResume).toFixed(2), composerAfter: grokComposer(await screen()) ?? null, journalFiles: existsSync(sessionDir) ? readdirSync(sessionDir) : null, frame,
      readyNote: 'host readiness is inferred (empty composer, journal files present, no open turn): a pty.send probe would be a fourth turn' });
  });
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
