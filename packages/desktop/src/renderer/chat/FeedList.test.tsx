/**
 * Лента вида «Chat» (ревью куска 3): дельта, меняющая один текст, перерисовывает одну строку (строка —
 * `memo`, обработчики стабильны); транскрипт субагента лента держит по `id` карточки — строка ушла из
 * DOM и вернулась, а транскрипт на месте без второго запроса; показ — последние 200 с пометкой.
 * Кусок 4b: просьба показать карточку агента — прокрутка к ней, снятое прилипание к низу, просьба гаснет.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import * as ReactVirtual from '@tanstack/react-virtual';
import type { FeedAgent, FeedItem } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { ChatEnvContext } from './chat-env.js';
import { FeedList, type OutboxPrompt } from './FeedList.js';
import { TRANSCRIPT_TAIL } from './items/AgentItem.js';

// Копия экспортов позволяет поставить scoped spy на CJS-export, сохранив настоящий хук.
vi.mock('@tanstack/react-virtual', async (importOriginal) => ({
  ...await importOriginal<typeof import('@tanstack/react-virtual')>(),
}));

/** Сколько раз рисовался текст каждого элемента — по `id`. */
const textRenders = vi.hoisted(() => new Map<string, number>());

vi.mock('./items/TextItem.js', () => ({
  TextItem: ({ item }: { item: { id: string; text: string } }) => {
    textRenders.set(item.id, (textRenders.get(item.id) ?? 0) + 1);
    return <div data-testid="chat-text">{item.text}</div>;
  },
}));

const REF: SessionRef = { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-01' };
const AT = '2026-10-01T00:00:00.000Z';

it('shows the active retry countdown and returns to working when output resumes', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(AT));
  try {
    const retry = {
      id: 'retry:6', at: AT, kind: 'error' as const,
      error: '429', message: 'Usage limit reached for 5 hour.',
      retry: { delayMs: 8000, attempt: 6, maxAttempts: 10 },
    };
    const view = render(feed([retry], { since: AT }));
    expect(screen.getByTestId('chat-working').textContent).toContain('Retrying in 8s · attempt 6/10');
    expect(screen.getByTestId('chat-error').textContent).toContain('429');
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByTestId('chat-working').textContent).toContain('Retrying in 5s');
    act(() => vi.advanceTimersByTime(5000));
    expect(screen.getByTestId('chat-working').textContent).toContain('Retrying…');
    view.rerender(feed([retry, text('answer', 'Recovered')], { since: AT }));
    expect(screen.getByTestId('chat-working').textContent).toContain(S.chat.working);
    view.rerender(feed([text('answer', 'Recovered'), { ...retry, retry: { ...retry.retry, resolved: true } }], { since: AT }));
    expect(screen.getByTestId('chat-working').textContent).toContain(S.chat.working);
    view.rerender(feed([retry]));
    expect(screen.queryByTestId('chat-working')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
const text = (id: string, body: string): FeedItem => ({ id, at: AT, kind: 'text', messageId: id, text: body, streaming: false });

let bridge: FakeBridge;

function feed(
  items: readonly FeedItem[],
  working?: { since: string | null },
  reveal?: { request: ({ agentId: string } | { itemId: string }) & { nonce: number }; onRevealed: (nonce: number) => void },
): JSX.Element {
  return (
    <ChatEnvContext.Provider value={{ bridge, sessionRef: REF }}>
      <FeedList
        items={items}
        queued={[]}
        note={null}
        {...(working === undefined ? {} : { working })}
        {...(reveal === undefined ? {} : { reveal: reveal.request, onRevealed: reveal.onRevealed })}
      />
    </ChatEnvContext.Provider>
  );
}

const originalOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
beforeEach(() => {
  // virtual-core мерит прокрутчик `offsetHeight` (в jsdom — 0, и список был бы пуст).
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute('data-testid') === 'chat-feed' ? 600 : 0;
    },
  });
  bridge = createFakeBridge();
  textRenders.clear();
});

afterEach(() => {
  cleanup();
  if (originalOffsetHeight !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', originalOffsetHeight);
});

describe('FeedList — прокрутчик как место возврата фокуса', () => {
  it('прокрутчик получает фокус программно (tabindex -1) и помечен: просмотр картинки вернёт фокус сюда, если строки с миниатюрой уже нет', () => {
    render(feed([text('a', 'one')]));
    const scroller = screen.getByTestId('chat-feed');

    expect(scroller.getAttribute('tabindex')).toBe('-1');
    expect(scroller.hasAttribute('data-preview-return')).toBe(true);
    scroller.focus();
    expect(document.activeElement).toBe(scroller);
  });
});

describe('FeedList — перерисовка по дельте', () => {
  it('дельта меняет один текст — перерисована одна строка, остальные нет', () => {
    const first = [text('a', 'one'), text('b', 'two'), text('c', 'three')];
    const view = render(feed(first));
    expect(Object.fromEntries(textRenders)).toEqual({ a: 1, b: 1, c: 1 });
    textRenders.clear();
    // Как `applyDelta`: новый массив, у нетронутых элементов — прежние ссылки.
    view.rerender(feed([first[0]!, text('b', 'two, longer'), first[2]!]));
    expect(Object.fromEntries(textRenders)).toEqual({ b: 1 });
    expect(screen.getAllByTestId('chat-text').map((row) => row.textContent)).toEqual(['one', 'two, longer', 'three']);
  });
});

function agent(): FeedAgent {
  return {
    id: 'ag',
    at: AT,
    kind: 'agent',
    toolUseId: 'tu-a',
    agentId: 'sub1',
    agentType: 'Explore',
    description: 'Look around',
    prompt: null,
    model: null,
    background: false,
    status: 'done',
    toolCount: 0,
    children: [],
  };
}

describe('FeedList — транскрипт субагента', () => {
  it('держится по id: строка ушла из DOM и вернулась — транскрипт показан без второго feed.snapshot', async () => {
    bridge.setHandler('feed.snapshot', () => ({ items: [text('s1', 'sub says hi')], revision: 0, schemaVersion: 1 }));
    const view = render(feed([agent()]));
    fireEvent.click(screen.getByRole('button', { name: S.chat.agent.details }));
    fireEvent.click(screen.getByRole('button', { name: S.chat.showTranscript }));
    expect((await screen.findByTestId('chat-agent-transcript')).textContent).toBe('sub says hi');

    view.rerender(feed([text('x', 'other')]));
    expect(screen.queryByTestId('chat-agent')).toBeNull();
    view.rerender(feed([agent()]));
    expect(screen.getByTestId('chat-agent-transcript').textContent).toBe('sub says hi');
    expect(bridge.calls.filter((call) => call.method === 'feed.snapshot')).toHaveLength(1);
  });

  it(`длинный транскрипт — последние ${TRANSCRIPT_TAIL} с пометкой «Showing the last 200 of N»`, async () => {
    const items = Array.from({ length: 250 }, (_, at) => text(`s${at}`, `line ${at}`));
    bridge.setHandler('feed.snapshot', () => ({ items, revision: 0, schemaVersion: 1 }));
    render(feed([agent()]));
    fireEvent.click(screen.getByRole('button', { name: S.chat.agent.details }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: S.chat.showTranscript }));
    });
    const area = await screen.findByTestId('chat-agent-transcript');
    expect(within(area).getByTestId('chat-agent-transcript-tail').textContent).toBe('Showing the last 200 of 250');
    const rows = [...area.children].slice(1).map((row) => row.textContent);
    expect(rows).toHaveLength(TRANSCRIPT_TAIL);
    expect(rows[0]).toBe('line 50');
    expect(rows.at(-1)).toBe('line 249');
  });
});

describe('FeedList — строка «Working…» (живая проверка 2026-10-02)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('без working строки нет; с working — спиннер, подпись и прошедшее время, раз в секунду', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T00:00:13.000Z'));
    const view = render(feed([text('a', 'one')]));
    expect(screen.queryByTestId('chat-working')).toBeNull();
    view.rerender(feed([text('a', 'one')], { since: AT }));
    expect(screen.getByTestId('chat-working').textContent).toBe(`${S.chat.working} 13s`);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByTestId('chat-working').textContent).toBe(`${S.chat.working} 15s`);
    // Прокручивается вместе с лентой: строка внутри прокручиваемой области.
    expect(screen.getByTestId('chat-feed').contains(screen.getByTestId('chat-working'))).toBe(true);
  });

  it('since null — без времени', () => {
    render(feed([text('a', 'one')], { since: null }));
    expect(screen.getByTestId('chat-working').textContent).toBe(S.chat.working);
  });
});

describe('FeedList — просьба показать карточку агента (кусок 4b)', () => {
  const ROW_PX = 100;
  const card = (id: string, agentId: string | null, status: FeedAgent['status'] = 'running'): FeedAgent => ({ ...agent(), id, agentId, status });
  const items = (): FeedItem[] => [text('a', 'one'), text('b', 'two'), text('c', 'three'), card('ag1', 'sub1'), text('d', 'four'), card('ag2', 'sub2', 'done')];

  /**
   * Прокрутчик в jsdom: высоты строк и ленты задаются руками, `scrollTo` запоминает смещение и шлёт `scroll`, как браузер
   * (виртуализатор после прокрутки сверяет положение по событию, иначе повторял бы её до предела попыток). Событие — позже
   * самой прокрутки, не внутри неё: браузер шлёт его отдельной задачей, а синхронное событие внутри эффекта ленты
   * заставило бы виртуализатор перерисовываться из жизненного цикла React.
   */
  function fakeScroller(): { scrollTo: ReturnType<typeof vi.fn>; top: () => number } {
    const el = screen.getByTestId('chat-feed');
    let top = 0;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 5000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    const scrollTo = vi.fn((options: { top: number }) => {
      top = options.top;
      queueMicrotask(() => el.dispatchEvent(new Event('scroll')));
    });
    (el as unknown as { scrollTo: typeof scrollTo }).scrollTo = scrollTo;
    return { scrollTo, top: () => top };
  }
  const settle = (): Promise<void> => act(async () => {});

  // Высота строки — `offsetHeight` (так её мерит virtual-core): внешний `beforeEach` оставил её только прокрутчику.
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute('data-testid') === 'chat-feed' ? 600 : this.hasAttribute('data-index') ? ROW_PX : 0;
      },
    });
  });

  it('находит карточку по agentId среди строк, прокручивает к ней (начало карточки у верха) и гасит просьбу с её nonce', async () => {
    const onRevealed = vi.fn();
    const view = render(feed(items()));
    const scroller = fakeScroller();
    view.rerender(feed(items(), undefined, { request: { agentId: 'sub2', nonce: 7 }, onRevealed }));
    await settle();
    // Строки 0–4 по 100px до карточки sub2 — она шестая.
    expect(scroller.scrollTo).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 5 * ROW_PX }));
    expect(onRevealed).toHaveBeenCalledTimes(1);
    expect(onRevealed).toHaveBeenCalledWith(7);
  });

  it('itemId: находит ждущую карточку разрешения по id элемента, прокручивает к ней и гасит просьбу; чужого id нет — просьба ждёт', async () => {
    const permission: FeedItem = {
      id: 'perm:1', cardId: 'perm:1', at: AT, kind: 'permission', state: 'pending', toolUseId: null,
      toolName: 'Bash', toolInput: { command: 'ls' }, suggestions: [], notified: false,
    };
    const list = [text('a', 'one'), text('b', 'two'), permission, text('c', 'three')];
    const onRevealed = vi.fn();
    const view = render(feed(list));
    const scroller = fakeScroller();
    view.rerender(feed(list, undefined, { request: { itemId: 'nope', nonce: 1 }, onRevealed }));
    await settle();
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(onRevealed).not.toHaveBeenCalled();
    view.rerender(feed(list, undefined, { request: { itemId: 'perm:1', nonce: 2 }, onRevealed }));
    await settle();
    expect(scroller.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 2 * ROW_PX }));
    expect(onRevealed).toHaveBeenCalledWith(2);
  });

  it('прилипание к низу снято: «Jump to latest» появилась, а новый элемент ленту обратно не уводит', async () => {
    const view = render(feed(items()));
    const scroller = fakeScroller();
    view.rerender(feed(items(), undefined, { request: { agentId: 'sub1', nonce: 1 }, onRevealed: vi.fn() }));
    await settle();
    expect(scroller.top()).toBe(3 * ROW_PX);
    expect(screen.getByRole('button', { name: S.chat.jumpToLatest })).toBeTruthy();
    view.rerender(feed([...items(), text('e', 'five')]));
    await settle();
    expect(scroller.top()).toBe(3 * ROW_PX);
  });

  it('карточки ещё нет (снимок вкладки не пришёл) — просьба ждёт: ни прокрутки, ни onRevealed; карточка пришла — исполняется', async () => {
    const onRevealed = vi.fn();
    const request = { agentId: 'sub1', nonce: 3 };
    const view = render(feed([text('a', 'one')], undefined, { request, onRevealed }));
    const scroller = fakeScroller();
    view.rerender(feed([text('a', 'one'), text('b', 'two')], undefined, { request, onRevealed }));
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(onRevealed).not.toHaveBeenCalled();
    view.rerender(feed([text('a', 'one'), text('b', 'two'), card('ag1', 'sub1')], undefined, { request, onRevealed }));
    await settle();
    expect(scroller.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 2 * ROW_PX }));
    expect(onRevealed).toHaveBeenCalledWith(3);
  });

  it('чужой agentId, карточка без agentId и не агент с таким же id — не та карточка: просьба ждёт', () => {
    const onRevealed = vi.fn();
    const view = render(feed([card('ag1', null), card('ag2', 'other'), text('sub1', 'sub1')]));
    const scroller = fakeScroller();
    view.rerender(feed([card('ag1', null), card('ag2', 'other'), text('sub1', 'sub1')], undefined, { request: { agentId: 'sub1', nonce: 1 }, onRevealed }));
    expect(scroller.scrollTo).not.toHaveBeenCalled();
    expect(onRevealed).not.toHaveBeenCalled();
  });

  it('без просьбы лента сама не прокручивается к карточкам', () => {
    const view = render(feed(items()));
    const scroller = fakeScroller();
    view.rerender(feed(items()));
    expect(scroller.scrollTo).not.toHaveBeenCalled();
  });
});


describe('FeedList — свёртка законченного хода', () => {
  const prompt = (id: string): FeedItem => ({ id, at: AT, kind: 'prompt', text: 'go', images: 0 });
  const tool = (id: string, name = 'Read'): FeedItem => ({ id, at: AT, kind: 'tool', toolUseId: id, name, input: { file_path: `/src/${id}.ts` }, status: 'done' });
  const turn = (id: string): FeedItem => ({ id, at: AT, kind: 'turn', durationMs: 151_000 });
  const finished = (): FeedItem[] => [prompt('p1'), tool('t1'), tool('t2', 'Bash'), text('a1', 'answer'), turn('u1')];

  it('законченный ход: строка статуса, заголовок группы, ответ; вызовов в DOM нет', () => {
    render(feed(finished()));
    expect(screen.getByTestId('chat-turn').textContent).toBe('Completed in 2m 31s');
    const header = screen.getByRole('button', { name: 'Read files, ran commands' });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.getAttribute('title')).toBe('Read files, ran commands');
    expect(screen.queryAllByTestId('chat-tool')).toHaveLength(0);
    expect(screen.getByTestId('chat-text').textContent).toBe('answer');
  });

  it.each(['replies', 'final'] as const)('keeps a local-only prompt between tools in %s fold mode', (fold) => {
    render(
      <ChatEnvContext.Provider value={{ bridge, sessionRef: REF }}>
        <FeedList items={finished()} fold={fold} note={null} queued={[{
          id: 'o1', text: 'local prompt', state: 'local',
          placement: { afterId: 't1', since: Date.parse(AT), attemptedAt: Date.parse(AT) },
        }]} />
      </ChatEnvContext.Provider>,
    );
    const bubble = screen.getByText('local prompt');
    const comesBefore = (left: Element, right: Element): boolean =>
      Boolean(left.compareDocumentPosition(right) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(comesBefore(screen.getByRole('button', { name: 'Read files' }), bubble)).toBe(true);
    expect(comesBefore(bubble, screen.getByRole('button', { name: 'Ran commands' }))).toBe(true);

    fireEvent.click(screen.getByTestId('chat-turn'));
    const [read, bash] = screen.getAllByTestId('chat-tool');
    expect(comesBefore(read!, bubble)).toBe(true);
    expect(comesBefore(bubble, bash!)).toBe(true);
  });

  it('заголовок раскрывает группу кликом и клавишей; фокус остаётся на кнопке', () => {
    render(feed(finished()));
    const header = screen.getByRole('button', { name: 'Read files, ran commands' });
    header.focus();
    fireEvent.click(header);
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(2);
    expect(document.activeElement).toBe(header);
    fireEvent.click(header);
    expect(screen.queryAllByTestId('chat-tool')).toHaveLength(0);
    expect(document.activeElement).toBe(header);
  });

  it('строка статуса хода раскрывает и сворачивает все его группы', () => {
    render(feed(finished()));
    const control = screen.getByTestId('chat-turn');
    expect(control.tagName).toBe('BUTTON');
    fireEvent.click(control);
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(2);
    expect(control.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(control);
    expect(screen.queryAllByTestId('chat-tool')).toHaveLength(0);
  });

  it('ход без групп — статичная строка, не кнопка', () => {
    render(feed([prompt('p1'), text('a1', 'answer'), turn('u1')]));
    expect(screen.getByTestId('chat-turn').tagName).toBe('DIV');
  });

  it('раскрытие группы у низа не прилипает к новому дну: заголовок остаётся на месте, «Jump to latest» возвращает вниз', () => {
    render(feed(finished()));
    expect(screen.queryByRole('button', { name: S.chat.jumpToLatest })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Read files, ran commands' }));
    expect(screen.getByRole('button', { name: S.chat.jumpToLatest })).toBeTruthy();
  });

  it('режим off — лента как раньше, черта «Turn finished»', () => {
    render(<ChatEnvContext.Provider value={{ bridge, sessionRef: REF }}><FeedList items={finished()} queued={[]} note={null} fold="off" /></ChatEnvContext.Provider>);
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(2);
    expect(screen.getByTestId('chat-turn').textContent).toBe('Turn finished · 3m');
  });

  it('свёрнутая группа держит тень под hidden=until-found; beforematch раскрывает группу', () => {
    render(feed(finished()));
    const shadow = screen.getByTestId('chat-process-shadow');
    expect(shadow.getAttribute('hidden')).toBe('until-found');
    expect(shadow.textContent).toContain('/src/t1.ts');
    expect(shadow.querySelector('button, a, img, input')).toBeNull();
    act(() => { shadow.dispatchEvent(new Event('beforematch')); });
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(2);
    expect(screen.queryByTestId('chat-process-shadow')).toBeNull();
  });

  it('фокус внутри вызова, когда ход заканчивается, — группа остаётся открытой', () => {
    const running = [prompt('p1'), tool('t1'), text('a1', 'answer')];
    const view = render(feed(running));
    const button = within(screen.getAllByTestId('chat-tool')[0]!).getByRole('button');
    button.focus();
    expect(document.activeElement).toBe(button);
    view.rerender(feed([...running, turn('u1')]));
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Read files' }).getAttribute('aria-expanded')).toBe('true');
  });

  it('фокус ушёл без blur (строку убрал виртуализатор) — ход сворачивается строкой статуса', () => {
    const running = [prompt('p1'), tool('t1'), text('a1', 'answer')];
    const view = render(feed(running));
    within(screen.getAllByTestId('chat-tool')[0]!).getByRole('button').focus();
    view.rerender(feed([...running, turn('u1')]));
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(1);
    // Фокус уходит на body, события blur строка не получает.
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(screen.getByTestId('chat-turn'));
    expect(screen.queryAllByTestId('chat-tool')).toHaveLength(0);
  });

  it('тень скрыта с первой отрисовки', () => {
    render(feed(finished()));
    expect(screen.getByTestId('chat-process-shadow').hasAttribute('hidden')).toBe(true);
  });

  it('reveal элемента из свёрнутой группы раскрывает её и зовёт onRevealed', () => {
    const onRevealed = vi.fn();
    render(feed(finished(), undefined, { request: { itemId: 't2', nonce: 7 }, onRevealed }));
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(2);
    expect(onRevealed).toHaveBeenCalledWith(7);
  });
});

describe('FeedList — поиск ⌘F (план 2026-11-01, задача 9)', () => {
  const ROW_PX = 100;
  const prompt = (id: string): FeedItem => ({ id, at: AT, kind: 'prompt', text: 'go', images: 0 });
  const tool = (id: string, output: string, name = 'Read'): FeedItem =>
    ({ id, at: AT, kind: 'tool', toolUseId: id, name, input: { file_path: `/src/${id}.ts` }, status: 'done', response: { text: output, size: output.length, truncated: false } }) as FeedItem;
  const turn = (id: string): FeedItem => ({ id, at: AT, kind: 'turn', durationMs: 1000 });
  // Законченный ход свёрнут: вызовы t1 и t2 лежат в группе, их вывод в DOM не лежит.
  const finished = (): FeedItem[] => [prompt('p1'), tool('t1', 'first needle here'), tool('t2', 'second needle here', 'Bash'), text('a1', 'answer'), turn('u1')];
  type Find = NonNullable<React.ComponentProps<typeof FeedList>['find']>;
  const target = (itemId: string, nonce: number, part: 'tool-output' | 'tool-name' | 'text' = 'tool-output'): Find => ({
    query: 'needle',
    target: { itemId, part, itemNth: 0, nonce },
  });
  const withFind = (items: readonly FeedItem[], find?: Find): JSX.Element => (
    <ChatEnvContext.Provider value={{ bridge, sessionRef: REF }}>
      <FeedList items={items} queued={[]} note={null} {...(find === undefined ? {} : { find })}>
        <div data-testid="slot" />
      </FeedList>
    </ChatEnvContext.Provider>
  );

  function fakeScroller(): { scrollTo: ReturnType<typeof vi.fn> } {
    const el = screen.getByTestId('chat-feed');
    let top = 0;
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 5000 });
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => top, set: (value: number) => { top = value; } });
    const scrollTo = vi.fn((options: { top: number }) => {
      top = options.top;
      queueMicrotask(() => el.dispatchEvent(new Event('scroll')));
    });
    (el as unknown as { scrollTo: typeof scrollTo }).scrollTo = scrollTo;
    return { scrollTo };
  }
  const settle = (): Promise<void> => act(async () => {});

  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.getAttribute('data-testid') === 'chat-feed' ? 600 : this.hasAttribute('data-index') ? ROW_PX : 0;
      },
    });
  });

  it('children лежат в рамке ленты (сюда встаёт полоса поиска)', () => {
    render(withFind(finished()));
    expect(screen.getByTestId('chat-feed').parentElement).toBe(screen.getByTestId('slot').parentElement);
  });

  it('цель в свёрнутой группе раскрывает группу, раскрывает вызов с выводом и прокручивает к строке', async () => {
    const view = render(withFind(finished()));
    const scroller = fakeScroller();
    expect(screen.queryAllByTestId('chat-tool')).toHaveLength(0);
    view.rerender(withFind(finished(), target('t2', 1)));
    await settle();
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(2);
    expect(screen.getByTestId('chat-tool-result').textContent).toBe('second needle here');
    expect(scroller.scrollTo).toHaveBeenCalled();
  });

  it('совпадение в имени вызова вызов не раскрывает, а вывод остаётся в DOM только у раскрытого', async () => {
    const view = render(withFind(finished()));
    fakeScroller();
    view.rerender(withFind(finished(), target('t1', 1, 'tool-name')));
    await settle();
    expect(screen.getAllByTestId('chat-tool')).toHaveLength(2);
    expect(screen.queryByTestId('chat-tool-result')).toBeNull();
  });

  it('поиск снимает прилипание к низу: «Jump to latest» появилась, новый элемент ленту не уводит', async () => {
    const view = render(withFind(finished()));
    fakeScroller();
    expect(screen.queryByRole('button', { name: S.chat.jumpToLatest })).toBeNull();
    view.rerender(withFind(finished(), target('t1', 1)));
    await settle();
    expect(screen.getByRole('button', { name: S.chat.jumpToLatest })).toBeTruthy();
  });

  it('цель с тем же nonce исполняется один раз; новый nonce на ту же цель — снова', async () => {
    vi.useFakeTimers();
    const useVirtualizer = vi.spyOn(ReactVirtual, 'useVirtualizer');
    try {
      const view = render(withFind(finished()));
      fakeScroller();
      const virtualizer = useVirtualizer.mock.results[0]!.value;
      const scrollToIndex = vi.spyOn(virtualizer, 'scrollToIndex');
      try {
        view.rerender(withFind(finished(), target('t1', 4)));
        await settle();
        expect(scrollToIndex.mock.calls).toEqual([[3, { align: 'center' }]]);
        view.rerender(withFind([...finished(), text('a2', 'later')], target('t1', 4)));
        await settle();
        // virtual-core может поправить DOM-прокрутку на кадре без нового запроса от поиска.
        act(() => vi.advanceTimersToNextFrame());
        expect(scrollToIndex).toHaveBeenCalledTimes(1);
        view.rerender(withFind([...finished(), text('a2', 'later')], target('t1', 5)));
        await settle();
        act(() => vi.advanceTimersToNextFrame());
        expect(scrollToIndex).toHaveBeenCalledTimes(2);
        expect(scrollToIndex).toHaveBeenLastCalledWith(3, { align: 'center' });
      } finally {
        view.unmount();
        scrollToIndex.mockRestore();
      }
    } finally {
      useVirtualizer.mockRestore();
      vi.useRealTimers();
    }
  });

  it('закрытая полоса забывает исполненную цель: тот же nonce в новой полосе снова работает', async () => {
    const view = render(withFind(finished()));
    const scroller = fakeScroller();
    view.rerender(withFind(finished(), target('t1', 1)));
    await settle();
    const first = scroller.scrollTo.mock.calls.length;
    view.rerender(withFind(finished()));
    view.rerender(withFind(finished(), target('t1', 1)));
    await settle();
    expect(scroller.scrollTo.mock.calls.length).toBeGreaterThan(first);
  });

  it('цели нет в ленте — ничего не прокручивается', async () => {
    const view = render(withFind(finished()));
    const scroller = fakeScroller();
    view.rerender(withFind(finished(), target('nope', 1)));
    await settle();
    expect(scroller.scrollTo).not.toHaveBeenCalled();
  });
});

describe('FeedList — строка очереди окна', () => {
  const row = (patch: Partial<OutboxPrompt>): OutboxPrompt => ({ id: 'o1', text: 'hello', failed: false, flying: false, retrying: false, ...patch });
  const renderOutbox = (entry: OutboxPrompt): { onRemove: ReturnType<typeof vi.fn>; onSendNow: ReturnType<typeof vi.fn> } => {
    const onRemove = vi.fn();
    const onSendNow = vi.fn();
    render(
      <ChatEnvContext.Provider value={{ bridge, sessionRef: REF }}>
        <FeedList items={[]} queued={[]} note={null} outbox={[entry]} onRemoveOutbox={onRemove} onSendNowOutbox={onSendNow} />
      </ChatEnvContext.Provider>,
    );
    return { onRemove, onSendNow };
  };

  it('первая попытка в полёте — «Sending…», без × и «Send now»', () => {
    renderOutbox(row({ flying: true }));
    const grey = screen.getByTestId('chat-queued');
    expect(grey.textContent).toContain(S.outbox.sending);
    expect(within(grey).queryByRole('button')).toBeNull();
  });

  it('элемент с отметкой retrying — «Waiting for the agent» и ×, без «Send now» и «Sending…»; × зовёт onRemove', () => {
    const { onRemove } = renderOutbox(row({ flying: true, retrying: true }));
    const grey = screen.getByTestId('chat-queued');
    expect(grey.textContent).toContain(S.outbox.waitingAgent);
    expect(grey.textContent).not.toContain(S.outbox.sending);
    expect(within(grey).queryByRole('button', { name: S.outbox.sendNow })).toBeNull();
    fireEvent.click(within(grey).getByRole('button', { name: S.outbox.remove }));
    expect(onRemove).toHaveBeenCalledWith('o1');
  });

  it('новая подпись — по-английски «Waiting for the agent»', () => {
    expect(S.outbox.waitingAgent).toBe('Waiting for the agent');
  });
});
