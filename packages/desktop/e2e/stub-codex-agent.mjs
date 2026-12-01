#!/usr/bin/env node
// Заглушка вместо настоящего `codex` для E2E окна (кусок 11a плана комнат Organic). Настоящий codex в
// автотестах не запускается никогда — даже с --version: вход, лимиты подписки, недетерминизм. Подмена
// бинаря — та же, что у claude: `PARLEY_CODEX_BIN` (`findRunnerBinary` в core), рядом со
// `stub-echo-agent.mjs`.
//
// Ведёт себя как Codex ровно настолько, насколько на это опирается хост (спека комнат, 3.6):
// - включает bracketed paste и пишет заголовок окна (OSC 0): `Ready | <id>`, кадры спиннера
//   `⠋ Working | <id>` во время хода, `[ ! ] Action Required | <id>` и уведомление OSC 9 при вопросе;
// - принимает ввод как поле Codex: вставка ESC[200~ … ESC[201~ копится в поле, Enter (\r) отправляет
//   (`enter: <текст>`), Tab (\t) ставит в очередь занятого агента (`tab: <текст>`);
// - по «отправленной» строке выполняет команду `STUB_*`:
//     STUB_WORK       — ход: заголовок со спиннером, пока не придёт STUB_READY или STUB_NOTE
//     STUB_READY      — конец хода: `Ready`
//     STUB_APPROVAL   — вопрос человеку: OSC 9 `Approval requested: …` и заголовок Action Required
//     STUB_QUESTION   — неузнанная форма вопроса для сырой панели: цифра 1–3 (`picked: <цифра>`), Enter без текста
//                       (`picked: default`) или текст с Enter (`enter: <текст>`), затем заголовок `Ready`
//     STUB_QUESTION_SCREEN — экран `request_user_input` Codex 0.166 по замеру; цифра отправляет вариант, стрелка вниз
//                       и Tab на последнем варианте открывают заметки, Enter отправляет введённый текст
//     STUB_APPROVAL_SCREEN [команда] — экран одобрения команды Codex 0.166 (форма с образца спайка: заголовок, `$ команда`,
//                       три пронумерованных варианта, строка-подсказка), OSC 9 `Approval requested` и заголовок Action Required;
//                       ждёт цифру 1–3 одним нажатием (`approved: <команда>`, `approved-always: <команда>`, `denied: <команда>`),
//                       затем заголовок `Ready`. `STUB_APPROVAL_SCREEN <команда> => <другая>` через 4 с печатает поверх прежнего экран
//                       с другой командой (экран сменился, пока человек ещё не ответил): `pty.send` в ожидающую сессию хост
//                       не пускает, поэтому смену экрана делает сама заглушка
//     STUB_LIMIT [текст] — лимит подписки (спека застрявших, 3.3 и 9): ход кончается ошибкой — в журнале треда
//                       `task_complete` с `error: { message, codex_error_info: 'usage_limit_exceeded' }` (нужен
//                       STUB_CODEX_SESSIONS), заголовок `Ready`, как у Codex; без текста — сообщение без времени сброса
//     STUB_NOTE <текст> — уведомление OSC 9 с этим текстом; спиннер молча замолкает, заголовок `Ready` не
//                       пишется. `STUB_NOTE Agent turn complete` — конец хода, как его видит хост без
//                       подмены `notify` (спека 2026-10-07, 5.5)
//     STUB_EXIT       — выход с кодом 0
//   Журнал Codex (STUB_CODEX_SESSIONS, спека ленты Codex 2026-10-07, 5.3) — команды, которые что-то пишут в него:
//     обычный ввод    — ход начат (`task_started`), текст — `UserMessage`
//     STUB_CMD <cmd>  — `CommandExecution` (`/bin/zsh -lc <cmd>`, вывод `ok`)
//     STUB_EDIT <путь> — `FileChange` с коротким unified diff
//     STUB_SAY <текст> — `AgentMessage` (final_answer), `task_complete`, затем OSC 9 `Agent turn complete`
//     STUB_SUBAGENT <тред> / STUB_SUBAGENT_DONE <тред> — агент: `SubAgentActivity` в журнале родителя и свой журнал
//     Esc во время хода — `turn_aborted`
//   Хуки Codex (спека 2026-10-07, 5.6; нужны `STUB_CODEX_HOOKS_TRUSTED=1` и `-c hooks.<Event>=[…]` в аргументах):
//     при старте — `SessionStart`; `STUB_CMD` — `PreToolUse`, запись журнала, `PostToolUse`;
//     STUB_PERMISSION <cmd> — `PermissionRequest` и печать в терминал по ответу моста: `approved`, `denied` или `prompt`
//                       (пустой ответ — окно одобрения TUI). Без `STUB_CODEX_HOOKS_TRUSTED` хуки не вызываются,
//                       как неодобренные.
//
// Окружение:
//   STUB_CODEX_NO_TITLE=1  — заголовков нет вовсе: экран входа или доверия к папке, которого агент не покидает
//   STUB_CODEX_THREAD=<id> — id треда в заголовке и в журнале
//   STUB_CODEX_VERSION=<x.y.z> — версия в ответе на --version (по умолчанию 0.44.0)
//   STUB_CODEX_SESSIONS=<каталог> — корень журналов: при старте создаётся rollout-файл треда
//   STUB_CODEX_HOOKS_TRUSTED=1 — хуки из `-c hooks.*` одобрены: заглушка их вызывает

import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { URL } from 'node:url';

// Проба версий хоста (`<команда> --version`): ответ как у настоящего Codex, выход сразу.
if (process.argv[2] === '--version') {
  process.stdout.write(`codex-cli ${process.env.STUB_CODEX_VERSION ?? '0.44.0'}\n`);
  process.exit(0);
}

// Каталог моделей (`codex debug models`; нормалайзер модели и effort 2026-10-06, спека 5.2): хост спрашивает его на
// старте, как версию. Ответ — урезанный каталог в форме настоящего (`fixtures/codex-debug-models.json`): две видимые
// модели не в порядке `priority` и одна скрытая — по ним E2E видит, что список пришёл от CLI, а не встроенный.
if (process.argv[2] === 'debug' && process.argv[3] === 'models') {
  process.stdout.write(readFileSync(new URL('./fixtures/codex-debug-models.json', import.meta.url), 'utf8'));
  process.exit(0);
}

// STUB_ARGV_LOG=<файл>: каждый запуск дописывает строку JSON с argv и окружением Parley — так E2E сверяет
// то, что хост передал агенту (флаги, системный слой, переменные навигатора), не читая настоящий процесс.
if (process.env.STUB_ARGV_LOG !== undefined && process.env.STUB_ARGV_LOG !== '') {
  const keep = Object.entries(process.env).filter(([name]) => name.startsWith('PARLEY_') || name.startsWith('HARNAS_') || name === 'SLASH_COMMAND_TOOL_CHAR_BUDGET');
  appendFileSync(process.env.STUB_ARGV_LOG, `${JSON.stringify({ argv: process.argv.slice(2), env: Object.fromEntries(keep), cwd: process.cwd() })}\n`);
}

// Хуки из `-c hooks.<Event>=[{hooks=[{type="command",command="<путь>",…}]}]`: событие → команда. Вызываются, только
// если человек «доверил» их (`STUB_CODEX_HOOKS_TRUSTED=1`) — как Codex не зовёт неодобренные.
const hookCommands = new Map();
{
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] !== '-c') continue;
    const match = /^hooks\.(\w+)=.*command="([^"]+)"/.exec(args[index + 1]);
    if (match !== null) hookCommands.set(match[1], match[2]);
  }
}
const HOOKS_TRUSTED = process.env.STUB_CODEX_HOOKS_TRUSTED === '1';

/** Вызов хука: JSON события — в stdin команды, ответ моста (stdout) — результат. Без доверия или хука — пустая строка. */
function callHook(event, extra) {
  const command = hookCommands.get(event);
  if (!HOOKS_TRUSTED || command === undefined) return Promise.resolve('');
  return new Promise((resolve) => {
    const child = spawn(command, [], { env: process.env, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(stdout));
    child.stdin.end(JSON.stringify({ session_id: THREAD, hook_event_name: event, cwd: process.cwd(), ...extra }));
  });
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const ARROW_DOWN = '\x1b[B';
const THREAD = process.env.STUB_CODEX_THREAD ?? '019ce3d5-584a-7be2-922e-b8185a8d7c19';
const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const out = (text) => process.stdout.write(text);
const title = (text) => out(`\x1b]0;${text}\x07`);
const line = (text) => out(`${text.replace(/\r?\n/g, '\r\n')}\r\n`);

let spinner = null;
const questionOptions = ['Red (Recommended)', 'Green', 'Blue', 'None of the above'];
const questionDescriptions = [
  'Select red as your preferred color.',
  'Select green as your preferred color.',
  'Select blue as your preferred color.',
  'Optionally, add details in notes (tab)',
];
/** Открыт вопрос: упрощённая форма для сырой панели или узнанная форма для карточки. */
let questionOpen = null;
let questionSelected = 0;
let questionNotes = '';
let questionRows = 0;

function clearQuestionScreen() {
  if (questionRows === 0) return;
  out(`\x1b[${questionRows}A\r\x1b[J`);
  questionRows = 0;
}

/** Перерисовка вопроса и поля заметок по замерам question-options и question-notes-open. */
function drawQuestionScreen() {
  clearQuestionScreen();
  const rows = ['  Question 1/1 (1 unanswered)', '  Which color do you prefer?', ''];
  for (const [index, option] of questionOptions.entries()) {
    const cursor = index === questionSelected ? '› ' : '  ';
    rows.push(`  ${cursor}${index + 1}. ${option.padEnd(22)}${questionDescriptions[index]}`);
  }
  rows.push('');
  if (questionOpen === 'notes') {
    rows.push(`  › ${questionNotes || 'Add notes'}`, '', '  tab or esc to clear notes | enter to submit answer');
  } else {
    rows.push('  tab to add notes | enter to submit answer | esc to interrupt');
  }
  const columns = process.stdout.columns ?? 80;
  questionRows = rows.reduce((count, row) => count + Math.max(1, Math.ceil(row.length / columns)), 0);
  line(rows.join('\n'));
}

function printQuestionScreen() {
  questionOpen = 'options';
  questionSelected = 0;
  questionNotes = '';
  drawQuestionScreen();
  title(`[ ! ] Action Required | ${THREAD}`);
}

function closeQuestion(answer) {
  clearQuestionScreen();
  questionOpen = null;
  if (answer !== null) line(answer);
  title(`Ready | ${THREAD}`);
}

/** Открыто одобрение `STUB_APPROVAL_SCREEN`: команда на экране; следующая цифра 1–3 отвечает на него. */
let approvalCommand = null;

function printApproval(command) {
  approvalCommand = command;
  line('');
  line('  Would you like to run the following command?');
  line('');
  line('  Environment: local');
  line('');
  line(`  Reason: Allow \`${command}\` to write in the read-only workspace?`);
  line('');
  line(`  $ ${command}`);
  line('');
  line('› 1. Yes, proceed (y)');
  line(`  2. Yes, and don't ask again for commands that start with \`${command}\` (p)`);
  line('  3. No, and tell Codex what to do differently (esc)');
  line('');
  line('  Press enter to confirm or esc to cancel');
  stopSpinner();
  out(`\x1b]9;Approval requested: ${command}\x07`);
  title(`[ ! ] Action Required | ${THREAD}`);
}

function answerApproval(digit) {
  const command = approvalCommand;
  approvalCommand = null;
  line(digit === '1' ? `approved: ${command}` : digit === '2' ? `approved-always: ${command}` : `denied: ${command}`);
  title(`Ready | ${THREAD}`);
}

// Журнал Codex: rollout-файл треда в корне STUB_CODEX_SESSIONS. Без переменной все функции ниже ничего не делают.
// Хост запускает бинарь и без терминала (клиент ролей `app-server` по stdio): журнал пишет только процесс под PTY.
const SESSIONS = process.stdin.isTTY ? process.env.STUB_CODEX_SESSIONS : undefined;
const VERSION = process.env.STUB_CODEX_VERSION ?? '0.44.0';
const CHILD_TASK = 'Найди все места, где строится карточка агента, и перечисли файлы со строками. '.repeat(3).slice(0, 200);
const EDIT_DIFF = '@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n';

/** Журнал одного треда: файл, счётчик `ordinal` и запись строки. */
function openRollout(threadId, meta) {
  if (SESSIONS === undefined || SESSIONS === '') return null;
  const now = new Date();
  const dir = path.join(SESSIONS, String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'), String(now.getUTCDate()).padStart(2, '0'));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-${now.toISOString().replace(/[:.]/g, '-')}-${threadId}.jsonl`);
  writeFileSync(file, '');
  const log = {
    ordinal: 0,
    write(type, payload) {
      appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), ordinal: log.ordinal, type, payload })}\n`);
      log.ordinal += 1;
    },
  };
  log.write('session_meta', { id: threadId, cli_version: VERSION, ...meta });
  return log;
}

const main = openRollout(THREAD, { cwd: process.cwd(), source: 'cli' });
main?.write('turn_context', {
  turn_id: 't0',
  model: 'gpt-6-astra',
  approval_policy: 'on-request',
  sandbox_policy: { type: 'workspace-write' },
});

let turn = 0;
let turnOpen = false;
let items = 0;
const children = new Map();

// STUB_MCP <tool> [json args]: Codex's real MCP server with root thread metadata. The
// thread/session proof is required before feed.progress will expose Codex rollout rows.
let mcpReady = null;
let mcpQueue = Promise.resolve();

function startMcp() {
  const override = process.argv.slice(2).find((arg) => arg.startsWith('mcp_servers.parley='));
  if (override === undefined) throw new Error('missing mcp_servers.parley Codex override');
  const command = /^mcp_servers\.parley=\{command=("(?:\\.|[^"\\])*")/.exec(override)?.[1];
  const argsRaw = /,args=(\[(?:"(?:\\.|[^"\\])*"(?:,\s*"(?:\\.|[^"\\])*")*)?\])/.exec(override)?.[1];
  const envRaw = /,env=\{(.*?)\},default_tools_approval_mode/s.exec(override)?.[1];
  if (command === undefined || argsRaw === undefined || envRaw === undefined) throw new Error('invalid mcp_servers.parley Codex override');
  const env = Object.fromEntries([...envRaw.matchAll(/([A-Za-z0-9_]+)=("(?:\\.|[^"\\])*")/g)].map(([, key, value]) => [key, JSON.parse(value)]));
  const child = spawn(JSON.parse(command), JSON.parse(argsRaw), { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  process.on('exit', () => child.kill());
  const pending = new Map();
  let nextId = 1;
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  readline.createInterface({ input: child.stdout }).on('line', (raw) => {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    const wait = pending.get(message.id);
    if (wait === undefined) return;
    pending.delete(message.id);
    if (message.error !== undefined) wait.reject(new Error(message.error.message));
    else wait.resolve(message.result);
  });
  child.on('exit', () => {
    for (const wait of pending.values()) wait.reject(new Error('parley-mcp exited'));
    pending.clear();
    mcpReady = null;
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  return request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stub-codex-agent', version: '0.0.0' } }).then(() => {
    send({ method: 'notifications/initialized' });
    return request;
  });
}

async function callMcp(inputLine) {
  const split = inputLine.indexOf(' ');
  const name = split === -1 ? inputLine : inputLine.slice(0, split);
  const args = split === -1 ? {} : JSON.parse(inputLine.slice(split + 1));
  mcpReady ??= startMcp();
  const request = await mcpReady;
  const result = await request('tools/call', { name, arguments: args, _meta: { threadId: THREAD, sessionId: THREAD } });
  const text = (result.content ?? []).map((part) => part.text ?? '').join(' ').replace(/\s+/g, ' ').trim();
  line(`mcp: ${name} -> ${text}`);
}

/** Ход начинается с первой записи; уже идущий не дублируется. */
function ensureTurn() {
  if (main === null || turnOpen) return;
  turn += 1;
  turnOpen = true;
  main.write('event_msg', { type: 'task_started', turn_id: `u${turn}` });
}

/** Законченный элемент хода `item_completed` в журнал треда. */
function item(log, threadId, body) {
  items += 1;
  log?.write('event_msg', { type: 'item_completed', thread_id: threadId, turn_id: `u${turn}`, item: { id: `it${items}`, ...body } });
}

function endTurn(type, extra) {
  if (main === null || !turnOpen) return;
  turnOpen = false;
  main.write('event_msg', { type, turn_id: `u${turn}`, ...extra });
}

/** Команды журнала: `true`, если строка — одна из них. */
function journalCommand(text) {
  if (main === null) return false;
  const rest = (name) => (text.startsWith(`${name} `) ? text.slice(name.length + 1) : null);
  const cmd = rest('STUB_CMD');
  const edit = rest('STUB_EDIT');
  const say = rest('STUB_SAY');
  const sub = rest('STUB_SUBAGENT');
  const subDone = rest('STUB_SUBAGENT_DONE');
  if (cmd !== null) {
    ensureTurn();
    const write = () => item(main, THREAD, { type: 'CommandExecution', command: ['/bin/zsh', '-lc', cmd], cwd: process.cwd(), parsed_cmd: [], source: 'agent', status: 'completed', aggregated_output: 'ok', exit_code: 0 });
    if (!HOOKS_TRUSTED) write();
    else {
      // С доверенными хуками: `PreToolUse` (id вызова — id будущего элемента журнала), запись, `PostToolUse`.
      const toolUseId = `it${items + 1}`;
      const hook = { tool_name: 'Bash', tool_use_id: toolUseId, tool_input: { command: cmd } };
      void callHook('PreToolUse', hook).then(() => {
        write();
        return callHook('PostToolUse', { ...hook, tool_response: { stdout: 'ok' } });
      });
    }
  } else if (edit !== null) {
    ensureTurn();
    item(main, THREAD, { type: 'FileChange', status: 'completed', changes: { [edit]: { type: 'update', unified_diff: EDIT_DIFF } } });
  } else if (say !== null) {
    ensureTurn();
    item(main, THREAD, { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'text', text: say }] });
    endTurn('task_complete', { last_agent_message: say, duration_ms: 1000 });
    stopSpinner();
    out('\x1b]9;Agent turn complete\x07');
  } else if (subDone !== null) {
    const child = children.get(subDone);
    if (child === undefined) return true;
    item(child, subDone, { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'text', text: 'Нашёл: reduce.ts:452' }] });
    item(main, THREAD, { type: 'SubAgentActivity', kind: 'completed', agent_thread_id: subDone, agent_path: '/root/explorer' });
  } else if (sub !== null) {
    ensureTurn();
    const path0 = '/root/explorer';
    const child = openRollout(sub, {
      parent_thread_id: THREAD,
      forked_from_id: THREAD,
      agent_nickname: 'explorer',
      subagent_history_start_ordinal: 1,
      source: { subagent: { thread_spawn: { parent_thread_id: THREAD, depth: 1, agent_path: path0, agent_nickname: 'explorer', agent_role: 'explorer' } } },
    });
    children.set(sub, child);
    child.write('response_item', { type: 'agent_message', author: '/root', recipient: path0, content: [{ type: 'input_text', text: CHILD_TASK }] });
    item(child, sub, { type: 'CommandExecution', command: ['/bin/zsh', '-lc', 'rg -n newAgent packages/core/src'], cwd: process.cwd(), parsed_cmd: [], source: 'agent', status: 'completed', aggregated_output: 'reduce.ts:452', exit_code: 0 });
    item(main, THREAD, { type: 'SubAgentActivity', kind: 'started', agent_thread_id: sub, agent_path: path0 });
  } else return false;
  return true;
}

function startWork() {
  clearInterval(spinner);
  let frame = 0;
  title(`${FRAMES[0]} Working | ${THREAD}`);
  spinner = setInterval(() => {
    frame = (frame + 1) % FRAMES.length;
    title(`${FRAMES[frame]} Working | ${THREAD}`);
  }, 60);
}

function stopSpinner() {
  clearInterval(spinner);
  spinner = null;
}

/** `STUB_PERMISSION <cmd>`: запрос разрешения через хук; ответ моста решает, что печатает «TUI». `true`, если строка — она. */
function permissionCommand(text) {
  if (!text.startsWith('STUB_PERMISSION ')) return false;
  const command = text.slice('STUB_PERMISSION '.length);
  // Пустой ответ — окно одобрения терминала.
  void callHook('PermissionRequest', { tool_name: 'Bash', tool_input: { command } }).then((answer) => {
    let behavior = '';
    try {
      behavior = JSON.parse(answer).hookSpecificOutput?.decision?.behavior ?? '';
    } catch {
      behavior = '';
    }
    line(behavior === 'allow' ? 'approved' : behavior === 'deny' ? 'denied' : 'prompt');
  });
  return true;
}

function submit(text, key) {
  if (text.startsWith('STUB_MCP ')) {
    line(`${key}: ${text}`);
    mcpQueue = mcpQueue.then(() => callMcp(text.slice('STUB_MCP '.length))).catch((error) => line(`mcp error: ${error.message}`));
    return undefined;
  }
  if (key === 'tab') {
    line(`tab: ${text}`);
    // Ход идёт (обычный ввод его открыл), и окно отправило строку в очередь Tab: команды журнала заглушка исполняет сразу.
    if (!permissionCommand(text)) journalCommand(text);
    return undefined;
  }
  line(`enter: ${text}`);
  // Ответ текстом на открытый вопрос (кроме самой команды STUB_QUESTION): вопрос закрыт.
  if (questionOpen === 'raw' && text !== '') closeQuestion(null);
  if (journalCommand(text)) return undefined;
  if (text === 'STUB_WORK') {
    // Ход в ленте начинается сообщением пользователя: без него `turnActive` хода не видит (кнопки Stop не будет).
    const fresh = !turnOpen;
    ensureTurn();
    if (fresh) item(main, THREAD, { type: 'UserMessage', content: [{ type: 'text', text }] });
    startWork();
  }
  else if (permissionCommand(text)) return undefined;
  else if (text === 'STUB_READY') {
    stopSpinner();
    title(`Ready | ${THREAD}`);
  } else if (text === 'STUB_APPROVAL_SCREEN' || text.startsWith('STUB_APPROVAL_SCREEN ')) {
    const [first, replacement] = text.slice('STUB_APPROVAL_SCREEN'.length).split('=>').map((part) => part.trim());
    printApproval(first || 'touch created.txt');
    if (replacement) setTimeout(() => printApproval(replacement), 4_000);
  } else if (text === 'STUB_QUESTION_SCREEN') {
    stopSpinner();
    printQuestionScreen();
  } else if (text === 'STUB_ASYNC_QUESTION') {
    openAsyncQuestion();
  } else if (text === 'STUB_QUESTION') {
    stopSpinner();
    questionOpen = 'raw';
    line('Which color do you prefer?');
    line('1. Red');
    line('2. Green');
    line('3. Blue');
    title(`[ ! ] Action Required | ${THREAD}`);
  } else if (text === 'STUB_APPROVAL') {
    // Пока Codex ждёт человека, спиннер не крутится: заголовок держит Action Required.
    stopSpinner();
    out('\x1b]9;Approval requested: ls -la\x07');
    title(`[ ! ] Action Required | ${THREAD}`);
  } else if (text === 'STUB_LIMIT' || text.startsWith('STUB_LIMIT ')) {
    // Лимит подписки: Codex кончает ход ошибкой и сразу пишет заголовок `Ready` — хост находит лимит по журналу треда.
    const message = text.slice('STUB_LIMIT'.length).trim() || "You've hit your usage limit. Try again later.";
    ensureTurn();
    endTurn('task_complete', { error: { message, codex_error_info: 'usage_limit_exceeded' }, duration_ms: 1000 });
    stopSpinner();
    title(`Ready | ${THREAD}`);
  } else if (text === 'STUB_NOTE' || text.startsWith('STUB_NOTE ')) {
    stopSpinner();
    out(`\x1b]9;${text.slice('STUB_NOTE'.length).trim()}\x07`);
  } else if (text === 'STUB_EXIT') process.exit(0);
  else if (main !== null && !text.startsWith('STUB_')) {
    // Обычный ввод человека или окна: ход начат, текст — сообщение пользователя.
    ensureTurn();
    item(main, THREAD, { type: 'UserMessage', content: [{ type: 'text', text }] });
  }
  return undefined;
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  void callHook('SessionStart', { source: 'startup' });
}
out('\x1b[?2004h');
line('stub-codex готов');
if (process.env.STUB_CODEX_NO_TITLE === '1') line('Do you trust the contents of this directory?');
else title(`Ready | ${THREAD}`);

let asyncQuestion = null;
const asyncTitle = 'Which color should we use after both delays?';
const asyncId = JSON.stringify(['request_user_input_async', 'call-delayed-answer', 0]);

function followUpScreen(rows) {
  out('\x1b[2J\x1b[H');
  line(rows.join('\n'));
}

function openAsyncQuestion() {
  ensureTurn();
  asyncQuestion = 'collapsed';
  main?.write('response_item', { type: 'function_call', name: 'request_user_input_async', call_id: 'call-delayed-answer',
    arguments: JSON.stringify({ questions: [{ title: asyncTitle, options: ['Blue', 'Green'] }] }) });
  followUpScreen(['• Queued follow-up inputs', '? 1 question', '⇧← to answer', '', '› Ask Codex to do anything']);
}

let composer = '';
let pasting = false;
let escTimer;
let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  for (;;) {
    const marker = pasting ? PASTE_END : PASTE_START;
    const at = pending.indexOf(marker);
    if (at === -1) {
      // Хвост может быть началом маркера, разрезанного между кусками чтения.
      const esc = pending.lastIndexOf('\x1b');
      const keep = esc !== -1 && marker.startsWith(pending.slice(esc)) ? pending.slice(esc) : '';
      const ready = pending.slice(0, pending.length - keep.length);
      pending = keep;
      if (pasting) composer += ready;
      else typed(ready);
      // Одинокий Esc — начало маркера вставки: если продолжения нет, это клавиша Esc (прерывание хода).
      if (pending === '\x1b') {
        clearTimeout(escTimer);
        escTimer = setTimeout(() => {
          if (pending !== '\x1b') return;
          pending = '';
          interrupt();
        }, 40);
      }
      return;
    }
    const before = pending.slice(0, at);
    pending = pending.slice(at + marker.length);
    if (pasting) {
      composer += before;
      line(`paste: ${composer}`);
      pasting = false;
    } else {
      typed(before);
      pasting = true;
    }
  }
});

/** Esc: идущий ход прерван — `turn_aborted`, спиннер молчит, заголовок `Ready`. */
function interrupt() {
  if (!turnOpen) return;
  stopSpinner();
  endTurn('turn_aborted', { reason: 'interrupted' });
  title(`Ready | ${THREAD}`);
}

/** Нажатия вне вставки: Enter отправляет, Tab — в очередь, остальное — набор. */
function typed(text) {
  if (text === '\x1b[1;2D' && asyncQuestion === 'collapsed') {
    asyncQuestion = 'opening';
    setTimeout(() => {
      asyncQuestion = 'editor';
      followUpScreen(['• Queued follow-up inputs', '', asyncTitle, '', '› 1. Blue', '2. Green', '3. Other',
        '', 'enter submit   ⌃] skip   ⇧→ main prompt']);
    }, 1_800);
    return;
  }
  if (text === '2' && (asyncQuestion === 'editor' || asyncQuestion === 'confirming')) {
    if (SESSIONS) appendFileSync(path.join(SESSIONS, 'follow-up-answer-keys.log'), '2\n');
    if (asyncQuestion === 'editor') {
      asyncQuestion = 'confirming';
      setTimeout(() => {
        asyncQuestion = null;
        followUpScreen(['› Ask Codex to do anything']);
        endTurn('task_complete');
        main?.write('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text',
          text: '<send_user_message_question_reply>\n' + JSON.stringify([{ questionItemId: asyncId, answer: 'Green' }])
            + '\n</send_user_message_question_reply>' }] });
      }, 2_400);
    }
    return;
  }
  const [first, ...rest] = text.split(ARROW_DOWN);
  typeCharacters(first);
  for (const chunk of rest) {
    if (questionOpen === 'options') {
      questionSelected = Math.min(questionSelected + 1, questionOptions.length - 1);
      drawQuestionScreen();
    } else typeCharacters(ARROW_DOWN);
    typeCharacters(chunk);
  }
}

function typeCharacters(text) {
  let notesChanged = false;
  for (const char of text) {
    // Одобрение открыто, поле пусто: цифра отвечает на него одним нажатием, как у Codex.
    if (approvalCommand !== null && composer === '' && char >= '1' && char <= '3') {
      answerApproval(char);
    } else if (questionOpen === 'notes') {
      if (char === '\r' || char === '\n') closeQuestion(`answer: ${questionNotes}`);
      else {
        questionNotes += char;
        notesChanged = true;
      }
    } else if (questionOpen === 'options' && composer === '' && /^[1-4]$/.test(char)) {
      closeQuestion(`answer: ${questionOptions[Number(char) - 1]}`);
    } else if (questionOpen === 'options' && char === '\t' && questionSelected === questionOptions.length - 1) {
      questionOpen = 'notes';
      drawQuestionScreen();
    } else if (questionOpen === 'raw' && composer === '' && char >= '1' && char <= '3') {
      // Вопрос открыт, поле пусто: цифра выбирает вариант, Enter — вариант по умолчанию.
      closeQuestion(`picked: ${char}`);
    } else if (questionOpen === 'raw' && composer === '' && (char === '\r' || char === '\n')) {
      closeQuestion('picked: default');
    } else if (char === '\r' || char === '\n') {
      const sent = composer;
      composer = '';
      submit(sent, 'enter');
    } else if (char === '\t') {
      const sent = composer;
      composer = '';
      submit(sent, 'tab');
    } else {
      composer += char;
    }
  }
  if (notesChanged && questionOpen === 'notes') drawQuestionScreen();
}

process.on('SIGHUP', () => process.exit(129));
process.on('SIGTERM', () => process.exit(0));
