// packages/desktop/src/main/browser/element-info.ts
/**
 * Роль, доступное имя и React выбранного элемента (спека браузера 3.8). По точке клика main находит узел через CDP
 * (`DOM.getNodeForLocation`; точка — в координатах документа, вызывающий прибавляет прокрутку через
 * `guest-data.ts#documentPoint`, спайк 0.4) и сверяет его с выбранным по тегу, id и классам последнего звена селектора
 * (`shared/css-selector.ts`): страница могла успеть поменяться. Совпал — дочитывает роль и имя из дерева доступности и
 * компонент React функцией `REACT_INFO_FN`. Не совпал узел, нет React или не вышел вызов — соответствующих полей нет:
 * выбор от этого не ломается.
 *
 * Узел метки во фрейме находит не точка, а сам скрипт (`mark-frames.ts`): ему нужна только вторая половина — `nodeInfo` по
 * `backendNodeId` в сеансе документа.
 */

import type { ReactComponentInfo } from '../../shared/browser-types.js';
import { selectorTail, type SelectorTail } from '../../shared/css-selector.js';
import { cutCodePoints } from './guest-data.js';
import type { Inspector } from './inspector.js';
import { parseReactInfo, REACT_INFO_FN } from './react-info.js';

export type CdpSender = Pick<Inspector, 'send'>;

export interface ElementInfo {
  role?: string;
  name?: string;
  react?: ReactComponentInfo[];
}

/** Роль — короткое слово CDP; имя — как текст элемента (`PICK_LIMITS.text`). */
export const ELEMENT_INFO_LIMITS = { role: 100, name: 500 } as const;

interface DescribedNode {
  localName?: unknown;
  attributes?: unknown;
}

interface AxNode {
  backendDOMNodeId?: unknown;
  ignored?: unknown;
  role?: { value?: unknown };
  name?: { value?: unknown };
}

/** Пробельные знаки ASCII, которыми HTML делит имена в `class` (и `guest-dom` — в `stableClasses`). */
const HTML_SPACE = '[ \\t\\n\\f\\r]';

/**
 * Есть ли `name` среди имён в `value`. Значение не раскладывается на имена: атрибут `class` задаёт страница, и `split`
 * по значению в десятки мегабайт — секунды и больше гигабайта кучи в main; регулярка читает его, ничего не выделяя.
 */
function hasClass(value: string, name: string): boolean {
  if (name === '') return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|${HTML_SPACE})${escaped}(?=${HTML_SPACE}|$)`).test(value);
}

/** Узел CDP (`DOM.describeNode`) — тот, что выбрал скрипт: тег, id и все классы последнего звена селектора. */
export function nodeMatches(node: DescribedNode | undefined, tail: SelectorTail): boolean {
  if (node === undefined || typeof node.localName !== 'string' || node.localName.toLowerCase() !== tail.tag) return false;
  const attributes: unknown[] = Array.isArray(node.attributes) ? node.attributes : [];
  const attribute = (name: string): string | null => {
    for (let index = 0; index + 1 < attributes.length; index += 2) {
      if (attributes[index] === name) return String(attributes[index + 1]);
    }
    return null;
  };
  if (tail.id !== null && attribute('id') !== tail.id) return false;
  // Имена в class делят пробельные знаки ASCII, как в HTML и в guest-dom (`stableClasses`), а не `\s`: тот режет и
  // неразрывный пробел, который CSS.escape в имени класса не экранирует, — звено селектора не нашло бы свой класс.
  const classes = attribute('class') ?? '';
  return tail.classes.every((name) => hasClass(classes, name));
}

/** Ответ или запасное значение, если не уложился в `ms` или отказал: страница в цикле не держит выбор. */
export function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** Команда CDP гостя в заданный сеанс; `null` — сеанс самой страницы, его инспектор и берёт без четвёртого аргумента. */
type Send = <T>(method: string, params?: Record<string, unknown>) => Promise<T>;

function sender(inspector: CdpSender, id: number, session: string | null): Send {
  return <T>(method: string, params?: Record<string, unknown>): Promise<T> => {
    if (session !== null) return inspector.send<T>(id, method, params, session);
    return params === undefined ? inspector.send<T>(id, method) : inspector.send<T>(id, method, params);
  };
}

/** Хвост очереди Accessibility каждой пары «гость, сеанс» (см. `exclusive`); запись живёт, пока в очереди есть вызовы. */
const accessibilityQueues = new Map<string, Promise<void>>();

/**
 * Задачи одного сеанса гостя — по очереди. Домен Accessibility включает и выключает каждый вызов `nodeInfo`, и второй выбор,
 * пока первый ещё читает дерево (⇧-клики подряд; вызов, которого вызывающий уже не ждёт по `withTimeout`, всё равно
 * доходит до конца), выключил бы домен под первым: у того пропали бы роль и имя. Больше общего состояния у вызовов нет
 * (`DOM` остаётся включённым, объекты страницы у каждого свои), поэтому по очереди идёт только эта часть, а не весь вызов:
 * застрявший раньше (на `DOM.enable`) очереди не касается, а застрявший в самом дереве держит её не дольше команды
 * инспектора (`CDP_COMMAND_MS`). Домен свой у каждого сеанса, и очередь тоже.
 */
function exclusive<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (accessibilityQueues.get(key) ?? Promise.resolve()).then(task);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  accessibilityQueues.set(key, tail);
  void tail.then(() => {
    // За нами никто не встал — записи не нужно, иначе карта росла бы на каждого гостя.
    if (accessibilityQueues.get(key) === tail) accessibilityQueues.delete(key);
  });
  return run;
}

function accessibility(send: Send, queue: string, backendNodeId: number): Promise<Pick<ElementInfo, 'role' | 'name'>> {
  return exclusive(queue, async () => {
    await send('Accessibility.enable');
    try {
      const tree = await send<{ nodes?: unknown }>('Accessibility.getPartialAXTree', { backendNodeId, fetchRelatives: false });
      const nodes: AxNode[] = Array.isArray(tree.nodes) ? tree.nodes : [];
      const node = nodes.find((candidate) => candidate.backendDOMNodeId === backendNodeId) ?? nodes[0];
      const out: Pick<ElementInfo, 'role' | 'name'> = {};
      if (node === undefined || node.ignored === true) return out;
      const role = node.role?.value;
      const name = node.name?.value;
      if (typeof role === 'string' && role !== '') out.role = cutCodePoints(role, ELEMENT_INFO_LIMITS.role).text;
      if (typeof name === 'string' && name !== '') out.name = cutCodePoints(name, ELEMENT_INFO_LIMITS.name).text;
      return out;
    } finally {
      // Дерево доступности страница ведёт, пока домен включён: держать его включённым незачем.
      await send('Accessibility.disable').catch(() => undefined);
    }
  });
}

async function reactInfo(send: Send, backendNodeId: number): Promise<ReactComponentInfo[] | undefined> {
  const resolved = await send<{ object?: { objectId?: unknown } }>('DOM.resolveNode', { backendNodeId });
  const objectId = resolved.object?.objectId;
  if (typeof objectId !== 'string') return undefined;
  try {
    const called = await send<{ result?: { value?: unknown } }>('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: REACT_INFO_FN,
      returnByValue: true,
    });
    return parseReactInfo(called.result?.value);
  } finally {
    await send('Runtime.releaseObject', { objectId }).catch(() => undefined);
  }
}

/** Роль, имя и React узла `backendNodeId` в сеансе его документа. Не бросает: не вышел вызов — поля нет. */
export async function nodeInfo(inspector: CdpSender, id: number, backendNodeId: number, session: string | null = null): Promise<ElementInfo> {
  const send = sender(inspector, id, session);
  const info: ElementInfo = await accessibility(send, `${id}:${session ?? ''}`, backendNodeId).catch(() => ({}));
  const react = await reactInfo(send, backendNodeId).catch(() => undefined);
  return react === undefined ? info : { ...info, react };
}

export async function elementInfo(inspector: CdpSender, id: number, point: { x: number; y: number } | null, selector: string): Promise<ElementInfo> {
  if (point === null) return {};
  try {
    await inspector.send(id, 'DOM.enable');
    const located = await inspector.send<{ backendNodeId?: unknown }>(id, 'DOM.getNodeForLocation', {
      x: Math.round(point.x),
      y: Math.round(point.y),
      includeUserAgentShadowDOM: false,
    });
    const backendNodeId = located.backendNodeId;
    if (typeof backendNodeId !== 'number') return {};
    const described = await inspector.send<{ node?: DescribedNode }>(id, 'DOM.describeNode', { backendNodeId });
    if (!nodeMatches(described.node, selectorTail(selector))) return {};
    return await nodeInfo(inspector, id, backendNodeId);
  } catch (error) {
    console.warn('[parley] element info failed', error);
    return {};
  }
}
