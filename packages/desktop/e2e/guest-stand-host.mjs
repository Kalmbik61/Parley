// Отдельный процесс: singleton базы/Host и HOME не затрагивают Playwright и основной Parley.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { promisify } from 'node:util';
import { closeWorkDb, createWork } from '@parley/core';
import { startHost } from '../../host/dist/host.js';
import { GUEST_CLAUDE_MIN_VERSION, guestClaudeVersionSupported } from '../../host/dist/guest/claude-versions.js';
import { prepareOwnSandboxRun } from '../../host/dist/own-sandbox/run.js';
import { ensureOwnSandboxChecked } from '../../host/dist/own-sandbox/check.js';
import { runOwnProbes } from '../../host/dist/own-sandbox/probes.js';
import { probeCliVersion } from '../../host/dist/providers/versions.js';
import { startBridge } from '../../remote/dist/bridge.js';
import { createRelay } from '../../relay/dist/server.js';
import { Store } from '../../relay/dist/store.js';
import { FAKE_TOKEN, claudeShell, startClaudeLab } from '../../host/test/claude-lab.ts';

const exec = promisify(execFile);
const home = process.env.PARLEY_HOME;
const userHome = process.env.HOME;
const root = process.cwd();
const manualDemo = process.env.PARLEY_GUEST_STAND_SCENARIO === 'manual-ru';
if (!home || !userHome || path.dirname(home) !== root || path.dirname(userHome) !== root || !root.startsWith('/private/tmp/gs-')) {
  throw new Error('Guest stand requires its disposable /tmp/gs-* directory and homes');
}
let host;
let bridge;
let bridgeProcess;
let bridgeExited;
let relay;
let lab;
let stopping;
const stop = () => stopping ??= (async () => {
  await bridge?.stop();
  if (bridgeProcess && bridgeProcess.exitCode === null && bridgeProcess.signalCode === null) {
    bridgeProcess.kill('SIGTERM');
    const timer = globalThis.setTimeout(() => bridgeProcess.kill('SIGKILL'), 10_000);
    try { await bridgeExited; } finally { globalThis.clearTimeout(timer); }
  }
  await host?.context.shutdown('guest-stand');
  await lab?.close();
  await relay?.close();
  closeWorkDb();
})();
for (const event of ['SIGTERM', 'SIGINT', 'disconnect']) process.once(event, () => { void stop().then(() => process.exit(0)); });

try {
  const version = (await exec(process.env.PARLEY_CLAUDE_BIN, ['--version'])).stdout.trim();
  const claudeVersion = /^(\d+\.\d+\.\d+) \(Claude Code\)$/.exec(version)?.[1] ?? null;
  if (!guestClaudeVersionSupported(claudeVersion)) {
    throw new Error(`Guest stand requires Claude Code ${GUEST_CLAUDE_MIN_VERSION} or newer; got ${version}`);
  }
  const checked = await ensureOwnSandboxChecked({ run: () => runOwnProbes({
    base: path.join(root, 'probes'), targets: 'fixture', profileHome: 'fixtures', humanReads: [],
    parleyHome: home, keychain: false, env: process.env,
  }) });
  if (checked?.state !== 'ok') throw new Error(`Guest stand sandbox probes failed: ${JSON.stringify(checked)}`);
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  await writeFile(path.join(projectPath, 'tracked.txt'), 'initial\n');
  await writeFile(path.join(projectPath, '.gitignore'), '.parley/\n');
  const git = (...args) => exec('/usr/bin/git', ['-C', projectPath, '-c', 'user.name=Synthetic', '-c', 'user.email=synthetic@example.invalid', '-c', 'commit.gpgsign=false', ...args]);
  await git('init', '-q', '-b', 'main');
  await git('add', 'tracked.txt', '.gitignore');
  await git('commit', '-q', '-m', 'Synthetic fixture');
  const work = await createWork(projectPath, { title: manualDemo ? 'Учебная рабочая область' : 'Synthetic guest Workspace' });
  await mkdir(path.join(home, 'desktop'), { recursive: true });
  await mkdir(path.join(home, 'remote'), { recursive: true });
  await writeFile(path.join(home, 'desktop/ui.json'), JSON.stringify({ version: 1, locale: manualDemo ? 'ru' : 'en', remoteAccess: true, remoteAccessEpoch: '' }));
  await writeFile(path.join(home, 'remote/devices.json'), '{"v":1,"devices":[]}\n');
  const hosted = process.env.PARLEY_GUEST_STAND_HOSTED ? JSON.parse(process.env.PARLEY_GUEST_STAND_HOSTED) : undefined;
  relay = createRelay({ store: new Store(null), log: () => {}, guest: hosted
    ? { mode: 'hosted', origins: [hosted.origin], root: hosted.root }
    : { mode: 'external', origins: ['https://guest.example.test'] } });
  await new Promise((resolve, reject) => { relay.server.once('error', reject); relay.server.listen(0, '127.0.0.1', resolve); });
  const port = relay.server.address().port;
  const frontReply = once(process, 'message');
  process.send({ type: 'relay', port });
  const [front] = await frontReply;
  const relayAddress = front.relay ?? `127.0.0.1:${port}`;
  await writeFile(path.join(home, 'remote/remote.json'), JSON.stringify({ v: 1, relay: relayAddress }));
  lab = await startClaudeLab(path.join(root, 'lab'));
  // Лаборатория сама обслуживает SSE. Перевооружаем один callback для любого числа свободных реплик.
  // CLI может объединять результат старого инструмента с новой репликой.
  const answeredTurns = new Set();
  const respond = async () => {
    const request = lab.requests.at(-1);
    // script() сбрасывает hits, но CLI требует уникальные tool_use id между ходами.
    const hits = lab.hits.slice();
    lab.script([respond]);
    lab.hits.push(...hits);
    // A fresh CLI can append a separate user Environment message after the actual prompt.
    const afterAssistant = request.messages.findLastIndex(message => message.role === 'assistant') + 1;
    const blocks = request.messages.slice(afterAssistant).flatMap(message => typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content);
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
    const start = text.lastIndexOf('{"type":"parley.guest.turn"');
    let input;
    if (start >= 0) input = JSON.parse(text.slice(start).split('\n')[0]);
    if ((!input || answeredTurns.has(input.id)) && blocks.some(block => block.type === 'tool_result')) {
      const result = blocks.filter(block => block.type === 'tool_result').at(-1);
      const denied = result.is_error === true;
      if (manualDemo) return { text: denied ? 'Владелец отклонил разрешение. Учебный файл не изменён.' : 'Учебная правка выполнена: в tracked.txt изолированной копии добавлена строка. Учебный сайт намеренно продолжает показывать ошибку. Завершите сессию у владельца, чтобы проверить локальную ветку.' };
      return { text: denied ? 'The edit was not applied.' : 'Fixed tracked.txt in the isolated copy.' };
    }
    if (input) answeredTurns.add(input.id);
    if (manualDemo && !input) return { text: 'Подготовка учебной пробы завершена. Это локальный сценарий без анализа моделью: покажите ошибку сохранения и отправьте отчёт. По команде «исправь» учебный CLI предложит фиксированную правку tracked.txt; решение принимает владелец.' };
    const prompt = input?.text ?? text.replace(/^Owner preparation:\n/, '');
    const readOnly = JSON.stringify(request.system ?? []).includes('You are the planner.');
    const fix = /(?:^|[^\p{L}\p{N}_])(?:исправь|fix)(?=$|[^\p{L}\p{N}_])/iu.test(prompt);
    if (fix && readOnly) return { text: manualDemo ? 'Выбрана читающая роль планировщика: учебный CLI может обсудить ошибку, но не будет менять файл.' : 'Read-only Planner: I can discuss the requested fix; files stay unchanged.' };
    if (fix) {
      const answer = claudeShell("printf '# SYNTHETIC_GUEST_FIX\\n' >> tracked.txt");
      if (manualDemo) answer.args.description = 'Учебная правка tracked.txt в изолированной копии';
      return answer;
    }
    if (!input) return { text: 'Private preparation ready. SYNTHETIC_PRIVATE_AGENT_REPLY' };
    if (prompt.includes('SYNTHETIC_SLOW_REPLY')) {
      // Медленный ответ: гость видит ожидание без текста, затем часть ответа в том же пузыре.
      await new Promise(resolve => globalThis.setTimeout(resolve, 8000));
      return { stream: { parts: ['Slow reply, first part.\n', 'Slow reply, last part.'], partDelayMs: 8000 } };
    }
    if (manualDemo) {
      const count = input.attachmentIds.length;
      const form = count === 1 ? 'вложение' : count >= 2 && count <= 4 ? 'вложения' : 'вложений';
      const received = input.text ? 'описание' : 'сообщение';
      const parts = [
        `Учебный CLI получил ${received}${count ? ` и ${count} ${form}` : ''}. Локальный сценарий без анализа моделью.\n`,
        'Модель материалы не анализировала: ответ передаётся по частям через локальный API.\n',
        'Файл и страница остаются учебными.\n',
        'Напишите «исправь», чтобы проверить правку учебного файла.',
      ];
      return { stream: { parts, partDelayMs: 3000 } };
    }
    return { text: `Synthetic reply to ${input.author.name}: ${prompt.slice(0, 1000)}` };
  };
  lab.script([respond]);
  host = await startHost({ home, limits: { codexRoot: path.join(userHome, '.codex/sessions') },
    probeVersion: async command => command === 'claude' ? probeCliVersion(command) : null,
    ownSandbox: { userHome, prepare: input => prepareOwnSandboxRun({ ...input, startProxy: lab.startProxy,
      planEnv: { ...input.planEnv, NODE_EXTRA_CA_CERTS: lab.caFile }, extraRead: [...(input.extraRead ?? []), lab.caFile] }) },
  });
  // Токен отдельного агента хранится в одноразовом доме, без чтения аккаунтов человека.
  const { createConnection } = await import('node:net');
  const { createInterface } = await import('node:readline');
  const { PROTOCOL_VERSION } = await import('@parley/protocol');
  const owner = createConnection(host.paths.socket);
  const lines = createInterface({ input: owner });
  await once(owner, 'connect');
  for (const [id, method, params] of [
    [1, 'hello', { token: await readFile(host.paths.token, 'utf8'), protocol: PROTOCOL_VERSION, client: 'desktop' }],
    [2, 'providers.setAgentToken', { provider: 'claude', token: FAKE_TOKEN }],
  ]) {
    const reply = new Promise(resolve => {
      const receive = line => {
        const message = JSON.parse(line);
        if (message.id !== id) return;
        lines.off('line', receive);
        resolve(message);
      };
      lines.on('line', receive);
    });
    owner.write(`${JSON.stringify({ id, method, params })}\n`);
    const message = await reply;
    if (message.error) throw new Error(JSON.stringify(message.error));
  }
  lines.close(); owner.destroy();
  if (front.caFile) {
    const env = { ...process.env, NODE_EXTRA_CA_CERTS: front.caFile };
    delete env.PARLEY_REMOTE_DEV_LOOPBACK;
    bridgeProcess = spawn(process.execPath, [fileURLToPath(new URL('../../remote/dist/main.js', import.meta.url))], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    bridgeExited = once(bridgeProcess, 'exit');
  } else {
    bridge = await startBridge({ home, hostName: 'Synthetic Mac', host: { socketPath: host.paths.socket, tokenPath: host.paths.token }, allowLoopbackRelay: true });
  }
  const deadline = Date.now() + 10_000;
  while (relay.registry.hostCount() !== 1) {
    if (bridgeProcess && (bridgeProcess.exitCode !== null || bridgeProcess.signalCode !== null)) throw new Error('Guest stand TLS Bridge exited');
    if (Date.now() >= deadline) throw new Error('Guest stand Bridge did not register with Relay');
    await new Promise(resolve => globalThis.setTimeout(resolve, 25));
  }
  process.send({ type: 'ready', projectPath, workId: work.work.id, relay: relayAddress });
} catch (error) {
  console.error(error);
  await stop();
  process.exit(1);
}
