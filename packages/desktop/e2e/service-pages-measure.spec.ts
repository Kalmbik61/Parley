import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, loadavg } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { mirrorPixel, servicePageCount, servicePageEval } from './service-pages.js';
import { quitApp, stopApp } from './stop-app.js';
import { stopHost } from './stop-host.js';
import { makeTempHome, makeTempProject } from './tmp.js';

/**
 * Замер ресурсов страниц сервиса (план 2026-12-11-browser-service-pages, задача 3.3). Это измерительный инструмент, а не тест
 * поведения: без `PARLEY_MEASURE=1` весь набор пропущен. Итог — файл JSON по пути `PARLEY_MEASURE_OUT` (и печать в вывод).
 * Покой по умолчанию 10 минут; `PARLEY_MEASURE_REST_MS` укорачивает его. `PARLEY_MEASURE_KINDS` — виды 12 страниц через запятую
 * (`text`, `anim`, `feed`), список повторяется по страницам; по умолчанию все три. Время действия меряется, только если есть `text`.
 * `PARLEY_MEASURE_TRAFFIC=1` — после замеров покоя ещё 20 секунд покоя со счётчиками: сообщения main в окно и события CDP страниц.
 * Каркас — `browser-service-core.spec.ts` (`PARLEY_SERVICE_PAGES=1`, настоящий `parley-mcp`, инструменты зовёт заглушка).
 *
 * Запуск из `packages/desktop`:
 *   PARLEY_MEASURE=1 PARLEY_MEASURE_OUT=<файл вне репозитория> caffeinate -is pnpm exec playwright test e2e/service-pages-measure.spec.ts --workers=1
 *
 * Адреса — только локальный сервер этого теста, дом и проект временные; буфера обмена и ввода уровня ОС нет.
 */

const dirname = path.dirname(fileURLToPath(import.meta.url));
const mainEntry = path.resolve(dirname, '../out/main/index.js');
const stubAgent = path.resolve(dirname, 'stub-echo-agent.mjs');

const MEASURE = process.env.PARLEY_MEASURE === '1';
const OUT = process.env.PARLEY_MEASURE_OUT ?? '';
const REST_MS = Number(process.env.PARLEY_MEASURE_REST_MS ?? 600_000);
const BASELINE_MS = Math.min(60_000, REST_MS);
const SAMPLE_MS = 10_000;
const TRAFFIC = process.env.PARLEY_MEASURE_TRAFFIC === '1';
const TRAFFIC_MS = 20_000;
/** Шаг опроса журнала заглушки — точность замера времени действия. */
const LOG_POLL_MS = 5;
/** Раздел браузера: `BROWSER_PARTITION` из `src/shared/browser-types.ts`. */
const PARTITION = 'persist:harnas-browser';

type Parley = { parley: { call: (method: string, params: unknown) => Promise<unknown>; notify: (method: string, params: unknown) => void } };

async function call<T>(window: Page, method: string, params: unknown): Promise<T> {
  return (await window.evaluate(({ method: name, params: body }) => (globalThis as unknown as Parley).parley.call(name, body), { method, params })) as T;
}

interface McpResult {
  session: string;
  tool: string;
  isError: boolean;
  text: string;
}

const readLines = async <T>(file: string): Promise<T[]> =>
  (await readFile(file, 'utf8').catch(() => ''))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as T);

// ---------- Страницы ----------

const HEAD = '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">';

const PARAGRAPH = '<p>A plain paragraph of an article: nothing moves here, nothing loads later, the page only keeps its text and layout in memory.</p>\n';
/** Статья: около 50 КБ текста, без скриптов. */
const TEXT_HTML = `${HEAD}<title>Text page</title><h1>Article</h1>\n${PARAGRAPH.repeat(Math.ceil(50_000 / PARAGRAPH.length))}`;

/** Приложение с анимацией: холст на всю страницу, заливка и 200 кругов в каждом кадре; счётчик кадров — `window.frames`. */
const ANIM_HTML = `${HEAD}<title>Anim page</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden; } canvas { display: block; width: 100%; height: 100%; }</style>
<canvas id="stage"></canvas>
<script>
const canvas = document.getElementById('stage');
const context = canvas.getContext('2d');
window.frames = 0;
function draw(time) {
  const width = Math.round(innerWidth * devicePixelRatio);
  const height = Math.round(innerHeight * devicePixelRatio);
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  context.fillStyle = 'rgb(20, 24, 32)';
  context.fillRect(0, 0, width, height);
  for (let i = 0; i < 200; i += 1) {
    context.fillStyle = 'hsl(' + ((i * 7) % 360) + ', 70%, 60%)';
    context.beginPath();
    context.arc(((i * 37 + time / 8) % width), ((i * 53 + time / 11) % height), 6 + (i % 10), 0, Math.PI * 2);
    context.fill();
  }
  window.frames += 1;
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);
</script>`;

/** Длинная лента: 500 карточек, каждые 2 секунды таймер добавляет карточку в начало. */
const FEED_HTML = `${HEAD}<title>Feed page</title>
<style>article { margin: 8px; padding: 8px; border: 1px solid #ccc; border-radius: 6px; font: 14px sans-serif; }</style>
<main id="feed"></main>
<script>
const feed = document.getElementById('feed');
let count = 0;
function card() {
  count += 1;
  const element = document.createElement('article');
  const title = document.createElement('h2');
  title.textContent = 'Card ' + count;
  const body = document.createElement('p');
  body.textContent = 'A card of a long feed: a title, a paragraph of text and a button.';
  const button = document.createElement('button');
  button.textContent = 'Open';
  element.append(title, body, button);
  return element;
}
for (let i = 0; i < 500; i += 1) feed.append(card());
setInterval(() => feed.prepend(card()), 2000);
</script>`;

/** Страница замера зеркала: клик красит фон (белый ↔ зелёный) и пишет время обработчика в `window.clickedAt`. */
const CLICK_HTML = `${HEAD}<title>Click page</title>
<style>html, body { margin: 0; height: 100%; background: rgb(255, 255, 255); }</style>
<script>
let green = false;
document.addEventListener('click', () => {
  window.clickedAt = Date.now();
  green = !green;
  document.body.style.background = green ? 'rgb(0, 128, 0)' : 'rgb(255, 255, 255)';
});
</script>
<body></body>`;

const PAGES: Record<string, string> = { '/text': TEXT_HTML, '/anim': ANIM_HTML, '/feed': FEED_HTML, '/click': CLICK_HTML };
const ALL_KINDS = ['text', 'anim', 'feed'] as const;
type Kind = (typeof ALL_KINDS)[number];
/** Виды по порядку 12 страниц (`PARLEY_MEASURE_KINDS`), список повторяется. */
const KINDS = (process.env.PARLEY_MEASURE_KINDS ?? ALL_KINDS.join(',')).split(',').map((item) => item.trim()) as Kind[];
/** Виды, которые в этом прогоне есть. */
const USED_KINDS = [...new Set(KINDS)];

// ---------- Условия прогона ----------

const run = (command: string, args: string[]): string => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

/** Заблокирован ли экран (`ioreg`). */
const screenLocked = (): boolean => /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(run('ioreg', ['-n', 'Root', '-d1', '-a']));

/** Источник питания: первая строка `pmset -g batt`. */
const powerSource = (): string => /'(.+)'/.exec(run('pmset', ['-g', 'batt']).split('\n')[0] ?? '')?.[1] ?? 'unknown';

/** Строки журнала питания о сне, пробуждении и дисплее. */
function powerEvents(): { at: number; event: string }[] {
  const out: { at: number; event: string }[] = [];
  for (const line of run('pmset', ['-g', 'log']).split('\n')) {
    const match = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d) (Sleep|Wake|DarkWake|Notification)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const [, day, time, hours, minutes, category, message] = match;
    const text = (message ?? '').trim();
    if (category === 'Notification' && !text.startsWith('Display is turned')) continue;
    out.push({ at: Date.parse(`${day}T${time}${hours}:${minutes}`), event: `${day} ${time} ${category}: ${category === 'Notification' ? text : text.split(' due to ')[0]}` });
  }
  return out;
}

/** Состояние дисплея по последнему событию журнала питания. */
const displayState = (events: { event: string }[]): string => {
  const last = events.filter((item) => item.event.includes('Display is turned')).at(-1)?.event ?? '';
  return last.includes('turned off') ? 'off' : last.includes('turned on') ? 'on' : 'unknown';
};

const screenNow = (): { locked: boolean; display: string; power: string; loadAverage: number[] } => ({
  locked: screenLocked(),
  display: displayState(powerEvents()),
  power: powerSource(),
  loadAverage: loadavg().map(round),
});

/** События сна и дисплея за отрезок прогона: `Sleep` внутри него делает замер недействительным. */
const eventsSince = (startedAt: number): string[] => powerEvents().filter((item) => item.at >= startedAt - 1000).map((item) => item.event);

function machine(): Record<string, unknown> {
  const [cpu, memory, logical] = run('sysctl', ['-n', 'machdep.cpu.brand_string', 'hw.memsize', 'hw.ncpu']).trim().split('\n');
  return { cpu, memoryBytes: Number(memory), logicalCpus: Number(logical ?? cpus().length), macOS: run('sw_vers', ['-productVersion']).trim() };
}

// ---------- Итог ----------

async function readResult(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(OUT, 'utf8').catch(() => '{}')) as Record<string, unknown>;
}

/** Дописывает части итога в файл и печатает их (без сырых замеров). */
async function save(part: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(OUT), { recursive: true });
  await writeFile(OUT, `${JSON.stringify({ ...(await readResult()), ...part }, null, 2)}\n`);
  console.log(JSON.stringify(part, (key, value: unknown) => (key === 'raw' ? undefined : value), 2));
}

const round = (value: number): number => Math.round(value * 1000) / 1000;

function stats(values: number[]): { median: number; max: number; samples: number } | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? (sorted[middle] as number) : ((sorted[middle - 1] as number) + (sorted[middle] as number)) / 2;
  return { median: round(median), max: round(sorted.at(-1) as number), samples: sorted.length };
}

// ---------- Замеры процессов ----------

interface ProcessSample {
  pid: number;
  type: string;
  memoryKb: number;
  /** `percentCPUUsage`: с предыдущего вызова `getAppMetrics`. */
  cpu: number;
  cpuSeconds: number | null;
  /** Доля одного ядра в процентах по `cumulativeCPUUsage` — для проверки единицы `percentCPUUsage`. */
  core: number | null;
}

interface Sample {
  at: number;
  processes: ProcessSample[];
  pages: { pid: number; url: string }[];
}

async function takeSample(app: ElectronApplication, previous: Sample | null): Promise<Sample> {
  const sample = await app.evaluate(
    ({ app: electronApp, webContents, session }, partition) => {
      const shared = session.fromPartition(partition);
      return {
        at: Date.now(),
        processes: electronApp.getAppMetrics().map((metric) => ({
          pid: metric.pid,
          type: metric.type,
          memoryKb: metric.memory.workingSetSize,
          cpu: metric.cpu.percentCPUUsage,
          cpuSeconds: metric.cpu.cumulativeCPUUsage ?? null,
        })),
        pages: webContents
          .getAllWebContents()
          .filter((item) => item.getType() !== 'webview' && item.session === shared)
          .map((item) => ({ pid: item.getOSProcessId(), url: item.getURL() })),
      };
    },
    PARTITION,
  );
  return {
    ...sample,
    processes: sample.processes.map((item) => {
      const before = previous?.processes.find((other) => other.pid === item.pid);
      const core =
        previous === null || before === undefined || before.cpuSeconds === null || item.cpuSeconds === null
          ? null
          : ((item.cpuSeconds - before.cpuSeconds) / ((sample.at - previous.at) / 1000)) * 100;
      return { ...item, core };
    }),
  };
}

/** `count` замеров раз в `SAMPLE_MS`; нулевой вызов (его CPU считается от прошлого, неизвестного) отбрасывается. */
async function sampleEvery(app: ElectronApplication, durationMs: number): Promise<Sample[]> {
  const count = Math.max(1, Math.floor(durationMs / SAMPLE_MS));
  let previous = await takeSample(app, null);
  const start = performance.now();
  const samples: Sample[] = [];
  for (let index = 1; index <= count; index += 1) {
    await sleep(Math.max(0, start + index * SAMPLE_MS - performance.now()));
    previous = await takeSample(app, previous);
    samples.push(previous);
  }
  return samples;
}

/** Роль процесса в замере: рендерер страницы сервиса, рендерер окна Parley или тип процесса Electron. */
const roleOf = (sample: Sample, item: ProcessSample): string => (sample.pages.some((page) => page.pid === item.pid) ? 'pages' : item.type === 'Tab' ? 'window' : item.type);

/** Из чего складывается приложение: суммы по процессам одной роли в каждом замере. */
function appRoles(samples: Sample[]): Record<string, unknown> {
  const roles = [...new Set(samples.flatMap((sample) => sample.processes.map((item) => roleOf(sample, item))))].sort();
  return Object.fromEntries(
    roles.map((role) => {
      const sums = (pick: (item: ProcessSample) => number): number[] =>
        samples.map((sample) => sample.processes.filter((item) => roleOf(sample, item) === role).reduce((total, item) => total + pick(item), 0));
      return [
        role,
        {
          memoryMiB: stats(sums((item) => item.memoryKb / 1024)),
          cpuPercent: stats(sums((item) => item.cpu)),
          cpuPercentOfCore: stats(sums((item) => item.core ?? 0)),
        },
      ];
    }),
  );
}

/** Всё приложение: суммы по всем процессам в каждом замере, затем медиана и максимум по замерам. */
function appTotals(samples: Sample[]): Record<string, unknown> {
  const sum = (sample: Sample, pick: (item: ProcessSample) => number): number => sample.processes.reduce((total, item) => total + pick(item), 0);
  return {
    memoryMiB: stats(samples.map((sample) => sum(sample, (item) => item.memoryKb) / 1024)),
    cpuPercent: stats(samples.map((sample) => sum(sample, (item) => item.cpu))),
    cpuPercentOfCore: stats(samples.map((sample) => sum(sample, (item) => item.core ?? 0))),
    processes: stats(samples.map((sample) => sample.processes.length)),
    processTypes: [...new Set(samples.flatMap((sample) => sample.processes.map((item) => item.type)))].sort(),
    roles: appRoles(samples),
  };
}

/** Страницы по видам: замеры процесса каждой страницы вида во все моменты. */
function pageKinds(samples: Sample[]): Record<string, unknown> {
  const of = (kind: Kind): ProcessSample[] =>
    samples.flatMap((sample) =>
      sample.pages
        .filter((page) => new URL(page.url).pathname === `/${kind}`)
        .flatMap((page) => sample.processes.filter((item) => item.pid === page.pid)),
    );
  return Object.fromEntries(
    USED_KINDS.map((kind) => {
      const items = of(kind);
      return [
        kind,
        {
          memoryMiB: stats(items.map((item) => item.memoryKb / 1024)),
          cpuPercent: stats(items.map((item) => item.cpu)),
          cpuPercentOfCore: stats(items.flatMap((item) => (item.core === null ? [] : [item.core]))),
        },
      ];
    }),
  );
}

/** Сумма памяти процессов страниц (каждый процесс один раз) в каждом замере. */
function pageProcesses(samples: Sample[]): Record<string, unknown> {
  const pids = (sample: Sample): number[] => [...new Set(sample.pages.map((page) => page.pid))];
  return {
    pages: stats(samples.map((sample) => sample.pages.length)),
    distinctProcesses: stats(samples.map((sample) => pids(sample).length)),
    memoryMiBSum: stats(
      samples.map((sample) => sample.processes.filter((item) => pids(sample).includes(item.pid)).reduce((total, item) => total + item.memoryKb, 0) / 1024),
    ),
    cpuPercentSum: stats(samples.map((sample) => sample.processes.filter((item) => pids(sample).includes(item.pid)).reduce((total, item) => total + item.cpu, 0))),
  };
}

// ---------- Счётчики обмена ----------

interface Traffic {
  seconds: number;
  /** Сообщения main → окно по каналам: вызовы `webContents.send` и размер аргументов. */
  sent: Record<string, { calls: number; bytes: number }>;
  /** События CDP страниц сервиса: вид страницы → метод → число. */
  cdp: Record<string, Record<string, number>>;
}

/** Считает в main за `durationMs`: подменяет `send` окна и слушает `debugger` каждой страницы сервиса, потом всё возвращает. */
async function countTraffic(app: ElectronApplication, durationMs: number): Promise<Traffic> {
  type Store = typeof globalThis & { parleyTraffic?: () => Traffic };
  await app.evaluate(({ BrowserWindow, webContents, session }, partition) => {
    const target = (BrowserWindow.getAllWindows()[0] as Electron.BrowserWindow).webContents;
    const sent: Traffic['sent'] = {};
    const cdp: Traffic['cdp'] = {};
    // Двоичное — по `byteLength`, остальное — по длине JSON.
    const size = (args: unknown[]): number => {
      let binary = 0;
      const text = JSON.stringify(args, function (this: Record<string, unknown>, key: string, value: unknown) {
        const original = this[key];
        if (!ArrayBuffer.isView(original) && !(original instanceof ArrayBuffer)) return value;
        binary += original.byteLength;
        return null;
      });
      return binary + text.length;
    };
    const hadOwnSend = Object.prototype.hasOwnProperty.call(target, 'send');
    const send = target.send;
    target.send = (channel: string, ...args: unknown[]): void => {
      const entry = (sent[channel] ??= { calls: 0, bytes: 0 });
      entry.calls += 1;
      entry.bytes += size(args);
      send.call(target, channel, ...args);
    };
    const shared = session.fromPartition(partition);
    const listeners = webContents
      .getAllWebContents()
      .filter((item) => item.getType() !== 'webview' && item.session === shared)
      .map((page) => {
        const kind = new URL(page.getURL()).pathname.slice(1);
        const listener = (_event: unknown, method: string): void => {
          const methods = (cdp[kind] ??= {});
          methods[method] = (methods[method] ?? 0) + 1;
        };
        page.debugger.on('message', listener);
        return { page, listener };
      });
    const startedAt = Date.now();
    (globalThis as Store).parleyTraffic = () => {
      if (hadOwnSend) target.send = send;
      else delete (target as { send?: unknown }).send;
      for (const { page, listener } of listeners) page.debugger.off('message', listener);
      return { seconds: (Date.now() - startedAt) / 1000, sent, cdp };
    };
  }, PARTITION);
  await sleep(durationMs);
  return app.evaluate(() => {
    const store = globalThis as Store;
    const result = (store.parleyTraffic as () => Traffic)();
    delete store.parleyTraffic;
    return result;
  });
}

/** Что из панели браузера есть в окне и что из этого видно. */
const panelElements = (window: Page): Promise<Record<string, { count: number; visible: number }>> =>
  window.evaluate(() =>
    Object.fromEntries(
      ['mirror-canvas', 'browser-panel'].map((id) => {
        const all = Array.from(document.querySelectorAll(`[data-testid="${id}"]`));
        return [id, { count: all.length, visible: all.filter((element) => element.checkVisibility({ visibilityProperty: true, opacityProperty: true })).length }];
      }),
    ),
  );

// ---------- Набор ----------

test.describe('замер ресурсов страниц сервиса (задача 3.3)', () => {
  test.skip(!MEASURE, 'замер, а не тест: только при PARLEY_MEASURE=1');
  test.setTimeout(25 * 60_000);
  let home: string;
  let project: string;
  let server: Server;
  let origin: string;
  let mcpLog: string;
  let app: ElectronApplication | null = null;

  test.beforeEach(async () => {
    expect(OUT, 'PARLEY_MEASURE_OUT: путь файла итога').not.toBe('');
    for (const kind of KINDS) expect(ALL_KINDS, 'PARLEY_MEASURE_KINDS').toContain(kind);
    home = await makeTempHome('service-pages-measure');
    project = await makeTempProject('service-pages-measure');
    mcpLog = path.join(home, 'mcp.jsonl');
    await writeFile(path.join(project, 'PARLEY.md'), 'E2E project rules.\n');
    server = createServer((req, res) => {
      const html = PAGES[new URL(req.url ?? '/', 'http://127.0.0.1').pathname];
      if (html === undefined) res.writeHead(404).end();
      else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  test.afterEach(async () => {
    await stopApp(app);
    app = null;
    await stopHost(home);
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function launch(): Promise<{ electronApp: ElectronApplication; window: Page }> {
    const env = {
      ...process.env,
      PARLEY_HOME: home,
      PARLEY_CLAUDE_BIN: stubAgent,
      PARLEY_CODEX_BIN: path.join(home, 'no-codex'),
      PARLEY_GLM_BIN: path.join(home, 'no-glm'),
      PARLEY_TERMINAL_RENDERER: 'dom',
      STUB_BRACKETED: '1',
      STUB_MCP_LOG: mcpLog,
      PARLEY_SKIP_VERSION_PROBE: '',
      PARLEY_SERVICE_PAGES: '1',
    };
    const electronApp = await electron.launch({ args: [mainEntry], env });
    app = electronApp;
    electronApp.on('window', (page) => page.on('dialog', (dialog) => void dialog.dismiss().catch(() => {})));
    const window = await electronApp.firstWindow();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setBounds({ x: 0, y: 0, width: 1400, height: 900 }));
    return { electronApp, window };
  }

  /** Окно и работа с двумя сессиями `lead` и `second` в одной комнате; человек выбирает только `lead`. */
  async function openApp() {
    const { electronApp, window } = await launch();
    await expect(window.getByTestId('landing')).toBeVisible();
    await call(window, 'wake.pause', {});

    const { workId } = await call<{ workId: string }>(window, 'works.create', { projectPath: project, title: 'e2e-service-pages-measure', goal: '' });
    const create = async (label: string): Promise<string> =>
      (await call<{ ref: { sessionId: string } }>(window, 'sessions.create', { projectPath: project, workId, provider: 'claude', label, task: '', parent: null })).ref.sessionId;
    const lead = await create('lead');
    const second = await create('second');
    const workKey = `${project} ${workId}`;
    const row = window.locator(`[data-work-key="${workKey}"] [data-session-id="${lead}"]`);
    await row.click();
    await expect(row).not.toContainText('not started', { timeout: 20_000 });
    await window.waitForTimeout(800);
    const roomId = (await call<{ roomId: string }>(window, 'rooms.create', { projectPath: project, workId, title: 'own-room', members: [lead, second], lead, quiet: true })).roomId;
    await expect(window.locator(`[data-work-key="${workKey}"] [data-room-row="${roomId}"]`).first()).toBeVisible();
    await expect(window.getByTestId('chat-view')).toBeVisible();
    return { electronApp, window, lead, second, workId, roomId, workKey };
  }

  type Opened = Awaited<ReturnType<typeof openApp>>;

  /** Строка `STUB_MCP` в терминал агента; время — от отправки строки до записи в журнале заглушки. */
  async function agentTool(
    { window, workId }: Pick<Opened, 'window' | 'workId'>,
    session: string,
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<McpResult & { ms: number }> {
    const before = (await readLines<McpResult>(mcpLog)).length;
    const started = performance.now();
    await window.evaluate(
      ([ref, data]) => (globalThis as unknown as Parley).parley.notify('pty.input', { ref, data }),
      [{ projectPath: project, workId, sessionId: session }, `STUB_MCP ${tool} ${JSON.stringify(args)}\r`] as const,
    );
    for (;;) {
      const lines = await readLines<McpResult>(mcpLog);
      if (lines.length > before) {
        const entry = lines[before] as McpResult;
        expect(entry.session).toBe(session);
        expect(entry.tool).toBe(tool);
        expect(entry.isError, entry.text).toBe(false);
        return { ...entry, ms: round(performance.now() - started) };
      }
      expect(performance.now() - started, `нет ответа ${tool}`).toBeLessThan(60_000);
      await sleep(LOG_POLL_MS);
    }
  }

  async function openPage(opened: Pick<Opened, 'window' | 'workId'>, session: string, args: Record<string, unknown>): Promise<string> {
    const result = await agentTool(opened, session, 'browser_open', args);
    const id = /Opened (t\d+):/.exec(result.text)?.[1];
    expect(id, result.text).toBeDefined();
    return id as string;
  }

  test('покой 12 страниц, время browser_action на живой и на холодной странице', async () => {
    await rm(OUT, { force: true });
    const startedAt = Date.now();
    let opened = await openApp();
    const { lead, second, roomId } = opened;
    const versions = await opened.electronApp.evaluate(() => ({ electron: process.versions.electron, chrome: process.versions.chrome }));
    await save({
      conditions: {
        startedAt: new Date(startedAt).toISOString(),
        ...machine(),
        ...versions,
        screenAtStart: screenNow(),
        restMs: REST_MS,
        sampleMs: SAMPLE_MS,
        logPollMs: LOG_POLL_MS,
        textPageBytes: Buffer.byteLength(TEXT_HTML),
        kinds: KINDS,
      },
    });

    // Базовые замеры: приложение с работой и двумя сессиями, страниц нет.
    expect(await servicePageCount(opened.electronApp)).toBe(0);
    const baseline = await sampleEvery(opened.electronApp, BASELINE_MS);
    await save({ baseline: { app: appTotals(baseline), raw: baseline } });

    // 12 страниц видов `KINDS` по кругу (по умолчанию по 4 каждого): 5 в чате lead, 5 в чате second, 2 в комнате.
    const pages: { kind: Kind; url: string; session: string; tab: string }[] = [];
    for (let index = 0; index < 12; index += 1) {
      const kind = KINDS[index % KINDS.length] as Kind;
      const owner = index < 5 ? 'lead' : index < 10 ? 'second' : 'room';
      const session = owner === 'second' ? second : lead;
      const url = `${origin}/${kind}?${owner}-${index}`;
      const tab = await openPage(opened, session, owner === 'room' ? { url, room: roomId } : { url, own: true });
      pages.push({ kind, url, session, tab });
    }
    expect(await servicePageCount(opened.electronApp)).toBe(12);

    // Покой: кнопку панели браузера сценарий не нажимает (панель в окне при этом видна — `traffic.window`).
    const animPages = pages.filter((page) => page.kind === 'anim');
    const framesNow = async (): Promise<{ at: number; frames: number[] }> => ({
      at: Date.now(),
      frames: await Promise.all(animPages.map(async (page) => (await servicePageEval<number>(opened.electronApp, page.url, 'window.frames')) as number)),
    });
    const cardsNow = async (): Promise<number[]> =>
      Promise.all(
        pages
          .filter((page) => page.kind === 'feed')
          .map(async (page) => (await servicePageEval<number>(opened.electronApp, page.url, "document.querySelectorAll('article').length")) as number),
      );
    const viewports = await Promise.all(
      USED_KINDS.map(async (kind) => {
        const page = pages.find((item) => item.kind === kind) as (typeof pages)[number];
        return servicePageEval<unknown>(opened.electronApp, page.url, '({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio, visibility: document.visibilityState })');
      }),
    );
    const screenBefore = screenNow();
    const framesStart = await framesNow();
    const cardsStart = await cardsNow();
    const samples = await sampleEvery(opened.electronApp, REST_MS);
    const framesEnd = await framesNow();
    const cardsEnd = await cardsNow();
    const seconds = (framesEnd.at - framesStart.at) / 1000;
    await save({
      rest: {
        seconds: round(seconds),
        samples: samples.length,
        screenBefore,
        screenAfter: screenNow(),
        mainWindowVisibility: await opened.window.evaluate(() => document.visibilityState),
        viewport: Object.fromEntries(USED_KINDS.map((kind, index) => [kind, viewports[index]])),
        kinds: pageKinds(samples),
        pageProcesses: pageProcesses(samples),
        app: appTotals(samples),
        animFrames: {
          start: framesStart.frames,
          end: framesEnd.frames,
          perSecond: framesEnd.frames.map((value, index) => round((value - (framesStart.frames[index] as number)) / seconds)),
        },
        feedCards: { start: cardsStart, end: cardsEnd },
        raw: samples,
      },
    });

    // Счётчики — после замеров CPU: сами они стоят main процессорного времени. Страницы и окно всё ещё в покое.
    if (TRAFFIC) await save({ traffic: { ...(await countTraffic(opened.electronApp, TRAFFIC_MS)), window: await panelElements(opened.window) } });

    // Живая страница `/text` (все 12 страниц ещё живы): пять кликов по координатам, для сравнения пять browser_tabs.
    const target = pages.find((page) => page.kind === 'text');
    if (target === undefined) {
      await save({ liveAction: null, coldAction: null, powerEventsDuringRest: eventsSince(startedAt), screenAtEndOfRest: screenNow() });
      return;
    }
    expect(await servicePageEval<boolean>(opened.electronApp, target.url, "window.clicks = 0; addEventListener('click', () => { window.clicks += 1; }); true")).toBe(true);
    const click = { tab: target.tab, action: 'click', x: 100, y: 200 };
    const liveClicks: number[] = [];
    for (let index = 0; index < 5; index += 1) liveClicks.push((await agentTool(opened, target.session, 'browser_action', click)).ms);
    const tabsCalls: number[] = [];
    for (let index = 0; index < 5; index += 1) tabsCalls.push((await agentTool(opened, target.session, 'browser_tabs')).ms);
    const live = {
      clickMs: liveClicks,
      click: stats(liveClicks),
      clicksSeenByPage: await servicePageEval<number>(opened.electronApp, target.url, 'window.clicks'),
      tabsMs: tabsCalls,
      tabs: stats(tabsCalls),
      livePages: await servicePageCount(opened.electronApp),
    };
    await save({ liveAction: live });

    // Холодная страница: три перезапуска приложения, первый browser_action по прежней странице.
    const cold: { ms: number; pagesBefore: number; reloadedNote: boolean; pagesAfter: number }[] = [];
    const pagesFile = path.join(home, 'desktop', 'browser-pages.json');
    for (let index = 0; index < 3; index += 1) {
      // Список страниц пишется на диск не сразу: выход — только после того, как запись есть в файле.
      await expect.poll(async () => (await readFile(pagesFile, 'utf8').catch(() => '')).includes(target.url), { timeout: 15_000 }).toBe(true);
      await quitApp(opened.electronApp);
      app = null;
      const again = await launch();
      await expect(again.window.getByTestId('app-shell')).toBeVisible();
      await call(again.window, 'wake.pause', {});
      opened = { ...opened, ...again };
      await expect(again.window.locator(`[data-work-key="${opened.workKey}"] [data-session-id="${target.session}"]`)).toBeVisible();
      // `browser_tabs` показывает, что main уже отвечает агенту, и страницу не загружает.
      const listed = await agentTool(opened, target.session, 'browser_tabs');
      const tab = /\b(t\d+)\b/.exec(listed.text.split('\n').find((line) => line.includes(target.url)) ?? '')?.[1];
      expect(tab, listed.text).toBeDefined();
      const pagesBefore = await servicePageCount(again.electronApp);
      const first = await agentTool(opened, target.session, 'browser_action', { ...click, tab });
      cold.push({ ms: first.ms, pagesBefore, reloadedNote: first.text.includes('The page was loaded again'), pagesAfter: await servicePageCount(again.electronApp) });
    }
    await save({
      coldAction: { runs: cold, ms: stats(cold.map((item) => item.ms)) },
      powerEventsDuringRest: eventsSince(startedAt),
      screenAtEndOfRest: screenNow(),
    });
  });

  test('задержка кадра зеркала: от обработчика клика на странице до смены цвета на холсте панели', async () => {
    const startedAt = Date.now();
    const opened = await openApp();
    const { window, lead, electronApp } = opened;
    const url = `${origin}/click`;
    const tab = await openPage(opened, lead, { url, own: true });
    const panel = window.locator(`[data-testid="browser-panel"][data-panel-owner="session:${lead}"]`);
    // Кнопка панели — переключатель: жать, только если панель ещё не видна.
    if (!(await panel.isVisible())) await window.getByRole('button', { name: 'Browser', exact: true }).first().click();
    await expect(panel).toBeVisible();
    const canvas: Locator = panel.locator('[data-testid="mirror-canvas"]:visible');
    await expect(canvas).toHaveCount(1, { timeout: 20_000 });
    const point = { x: 250, y: 300 };
    await expect.poll(async () => (await mirrorPixel(panel, point.x, point.y))?.[0] ?? 0, { timeout: 20_000 }).toBeGreaterThan(235);

    const screenBefore = screenNow();
    const delays: (number | null)[] = [];
    for (let index = 0; index < 10; index += 1) {
      const color = index % 2 === 0 ? [0, 128, 0] : [255, 255, 255];
      // Ожидание цвета ставится до клика: цикл `requestAnimationFrame` окна; срок — запасной, по таймеру.
      const seen = canvas.evaluate(
        (element, args) =>
          new Promise<number | null>((resolve) => {
            const el = element as HTMLCanvasElement;
            const context = el.getContext('2d') as CanvasRenderingContext2D;
            const giveUp = setTimeout(() => resolve(null), args.timeoutMs);
            const step = (): void => {
              const scale = el.width / el.clientWidth;
              const data = context.getImageData(Math.round(args.x * scale), Math.round(args.y * scale), 1, 1).data;
              if (args.color.every((channel, at) => Math.abs((data[at] ?? 0) - channel) <= 20)) {
                clearTimeout(giveUp);
                resolve(Date.now());
              } else requestAnimationFrame(step);
            };
            requestAnimationFrame(step);
          }),
        { ...point, color, timeoutMs: 15_000 },
      );
      await agentTool(opened, lead, 'browser_action', { tab, action: 'click', x: 100, y: 100 });
      const seenAt = await seen;
      const clickedAt = await servicePageEval<number>(electronApp, url, 'window.clickedAt');
      expect(clickedAt).not.toBeNull();
      delays.push(seenAt === null ? null : seenAt - (clickedAt as number));
      // Следующий клик — по уже неподвижной странице.
      await sleep(1000);
    }
    const measured = delays.filter((value): value is number => value !== null);
    await save({
      mirrorDelay: {
        ms: delays,
        stats: stats(measured),
        notSeen: delays.length - measured.length,
        screenBefore,
        screenAfter: screenNow(),
        mainWindowVisibility: await window.evaluate(() => document.visibilityState),
        powerEvents: eventsSince(startedAt),
      },
      finishedAt: new Date().toISOString(),
    });
  });
});
