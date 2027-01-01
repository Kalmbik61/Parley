/**
 * Панели браузера хозяев — чистые операции над раскладкой (этап B2, спека браузера 3.10). Разбор с диска и перенос
 * `panels` через `pruneLayout` — в `tree.test.ts`; действия окна над стором — в `browser/panel/actions.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import type { ServicePageInfo, ServicePanelInfo } from '../../shared/browser-types.js';
import type { BrowserOwner, WorkLayout } from '../../shared/layout-types.js';
import {
  activatePanelPage,
  addPanelPage,
  closePanelPage,
  ownerOfPage,
  panelOf,
  prunePanels,
  setPanelOpen,
  setPanelPaused,
  setPanelWidth,
  setPlanOpen,
  setPlanWidth,
  updatePanelPage,
  withServicePanels,
} from './panels.js';
import { ownerKey } from './ids.js';
import { emptyLayout, PANEL_LIMITS } from './tree.js';

/** Одна пустая раскладка на файл: `emptyLayout()` каждый раз берёт новый случайный id группы. */
const EMPTY = emptyLayout();
const CHAT: BrowserOwner = { kind: 'session', sessionId: 's-01' };
const ROOM: BrowserOwner = { kind: 'room', roomId: 'r-01' };

function page(n: number, url = `http://localhost:${3000 + n}/`): { id: string; url: string } {
  return { id: `bp-00000${n}`, url };
}

/** Раскладка с панелью `owner` из страниц 1…`count`; активна последняя. */
function withPages(count: number, owner: BrowserOwner = CHAT): WorkLayout {
  let layout = EMPTY;
  for (let n = 1; n <= count; n += 1) {
    const result = addPanelPage(layout, owner, page(n));
    expect(result.error).toBeNull();
    layout = result.layout;
  }
  return layout;
}

describe('addPanelPage', () => {
  it('первая страница создаёт панель: открыта, ширина по умолчанию, страница активна', () => {
    const { layout, error } = addPanelPage(EMPTY, CHAT, page(1));
    expect(error).toBeNull();
    expect(layout.panels).toEqual({ 'session:s-01': { open: true, width: PANEL_LIMITS.defaultWidth, pages: [page(1)], active: 'bp-000001' } });
  });

  it('следующая встаёт в конец, становится активной и открывает закрытую панель; ширина и страницы прежние', () => {
    const closed = setPanelOpen(withPages(1), CHAT, false);
    const widened = setPanelWidth(closed, CHAT, 600);
    const { layout } = addPanelPage(widened, CHAT, page(2));
    expect(panelOf(layout, CHAT)).toEqual({ open: true, width: 600, pages: [page(1), page(2)], active: 'bp-000002' });
  });

  it('панель комнаты и панель сессии — разные записи', () => {
    const layout = addPanelPage(withPages(1), ROOM, page(7)).layout;
    expect(Object.keys(layout.panels ?? {})).toEqual(['session:s-01', 'room:r-01']);
    expect(panelOf(layout, ROOM)?.pages).toEqual([page(7)]);
  });

  it('шестая страница — too-many-pages, раскладка та же ссылка', () => {
    const full = withPages(PANEL_LIMITS.pages);
    const result = addPanelPage(full, CHAT, page(9));
    expect(result.error).toBe('too-many-pages');
    expect(result.layout).toBe(full);
  });

  it('входную раскладку не меняет', () => {
    const before = withPages(2);
    const snapshot = JSON.stringify(before);
    addPanelPage(before, CHAT, page(3));
    expect(JSON.stringify(before)).toBe(snapshot);
  });
});

describe('setPanelPaused', () => {
  it('ставит паузу и снимает: поле удаляется, а не пишется false; остальное цело', () => {
    const layout = withPages(2);
    const paused = setPanelPaused(layout, CHAT, true);
    expect(panelOf(paused, CHAT)).toEqual({ ...panelOf(layout, CHAT), paused: true });
    const resumed = setPanelPaused(paused, CHAT, false);
    expect(panelOf(resumed, CHAT)).toEqual(panelOf(layout, CHAT));
    expect('paused' in (panelOf(resumed, CHAT) ?? {})).toBe(false);
  });

  it('Resume сохраняет неизвестное поле панели', () => {
    const layout = withPages(2);
    const panel = panelOf(layout, CHAT)!;
    const future: WorkLayout = { ...layout, panels: { [ownerKey(CHAT)]: { ...panel, paused: true, futureField: 7 } as typeof panel } };
    const resumed = setPanelPaused(future, CHAT, false);
    expect(panelOf(resumed, CHAT)).toEqual({ ...panel, futureField: 7 });
    expect('paused' in (panelOf(resumed, CHAT) ?? {})).toBe(false);
  });

  it('то же состояние и несуществующая панель — та же ссылка', () => {
    const layout = withPages(1);
    expect(setPanelPaused(layout, CHAT, false)).toBe(layout);
    expect(setPanelPaused(layout, ROOM, true)).toBe(layout);
  });
});

describe('setPanelOpen', () => {
  it('прячет и показывает; страницы и активная остаются', () => {
    const layout = withPages(2);
    const closed = setPanelOpen(layout, CHAT, false);
    expect(panelOf(closed, CHAT)).toMatchObject({ open: false, pages: [page(1), page(2)], active: 'bp-000002' });
    expect(panelOf(setPanelOpen(closed, CHAT, true), CHAT)?.open).toBe(true);
  });

  it('то же состояние и несуществующая панель — та же ссылка', () => {
    const layout = withPages(1);
    expect(setPanelOpen(layout, CHAT, true)).toBe(layout);
    expect(setPanelOpen(layout, ROOM, true)).toBe(layout);
    expect(setPanelOpen(EMPTY, CHAT, false)).toBe(EMPTY);
  });
});

describe('closePanelPage', () => {
  it('закрыта активная — активной становится сосед справа, иначе слева', () => {
    const layout = withPages(3);
    const middle = activatePanelPage(layout, CHAT, 'bp-000002');
    expect(panelOf(closePanelPage(middle, CHAT, 'bp-000002'), CHAT)?.active).toBe('bp-000003');
    expect(panelOf(closePanelPage(layout, CHAT, 'bp-000003'), CHAT)?.active).toBe('bp-000002');
  });

  it('закрыта неактивная — активная прежняя', () => {
    const closed = closePanelPage(withPages(3), CHAT, 'bp-000001');
    expect(panelOf(closed, CHAT)).toMatchObject({ active: 'bp-000003', pages: [page(2), page(3)] });
  });

  it('последняя страница уносит панель; поле panels уходит с последней панелью', () => {
    const both = addPanelPage(withPages(1), ROOM, page(8)).layout;
    const noChat = closePanelPage(both, CHAT, 'bp-000001');
    expect(Object.keys(noChat.panels ?? {})).toEqual(['room:r-01']);
    const none = closePanelPage(noChat, ROOM, 'bp-000008');
    expect(none).toEqual(EMPTY);
    expect('panels' in none).toBe(false);
  });

  it('openedBy остаётся у страниц, которые не закрывали, и у страницы после смены адреса', () => {
    const agent = { ...page(1), openedBy: 'agent' as const };
    const layout = addPanelPage(addPanelPage(EMPTY, CHAT, agent).layout, CHAT, page(2)).layout;
    expect(panelOf(closePanelPage(layout, CHAT, 'bp-000002'), CHAT)?.pages).toEqual([agent]);
    expect(panelOf(updatePanelPage(layout, CHAT, 'bp-000001', { url: 'http://localhost:3999/' }), CHAT)?.pages[0]).toEqual({ ...agent, url: 'http://localhost:3999/' });
  });

  it('нет такой страницы или панели — та же ссылка', () => {
    const layout = withPages(1);
    expect(closePanelPage(layout, CHAT, 'bp-nope')).toBe(layout);
    expect(closePanelPage(layout, ROOM, 'bp-000001')).toBe(layout);
  });
});

describe('activatePanelPage', () => {
  it('делает страницу активной; уже активная и чужая — та же ссылка', () => {
    const layout = withPages(2);
    expect(panelOf(activatePanelPage(layout, CHAT, 'bp-000001'), CHAT)?.active).toBe('bp-000001');
    expect(activatePanelPage(layout, CHAT, 'bp-000002')).toBe(layout);
    expect(activatePanelPage(layout, CHAT, 'bp-nope')).toBe(layout);
  });
});

describe('updatePanelPage', () => {
  it('адрес и размер ложатся на свою страницу, другие не меняются; размер null — Fit, поля нет', () => {
    const layout = withPages(2);
    const sized = updatePanelPage(layout, CHAT, 'bp-000001', { url: 'http://localhost:5173/a', viewport: { preset: 'tablet', rotated: false, dpr: 1 } });
    expect(panelOf(sized, CHAT)?.pages).toEqual([
      { id: 'bp-000001', url: 'http://localhost:5173/a', viewport: { preset: 'tablet', rotated: false, dpr: 1 } },
      page(2),
    ]);
    const fit = updatePanelPage(sized, CHAT, 'bp-000001', { viewport: null });
    expect(panelOf(fit, CHAT)?.pages[0]).toEqual({ id: 'bp-000001', url: 'http://localhost:5173/a' });
    expect('viewport' in (panelOf(fit, CHAT)?.pages[0] ?? {})).toBe(false);
  });

  it('тот же адрес, нет страницы или панели — та же ссылка', () => {
    const layout = withPages(1);
    expect(updatePanelPage(layout, CHAT, 'bp-000001', { url: page(1).url })).toBe(layout);
    expect(updatePanelPage(layout, CHAT, 'bp-000001', {})).toBe(layout);
    expect(updatePanelPage(layout, CHAT, 'bp-nope', { url: 'http://x/' })).toBe(layout);
    expect(updatePanelPage(layout, ROOM, 'bp-000001', { url: 'http://x/' })).toBe(layout);
  });
});

describe('setPanelWidth', () => {
  it('ширина округляется и не меньше 320; нечисло и та же ширина — та же ссылка', () => {
    const layout = withPages(1);
    expect(panelOf(setPanelWidth(layout, CHAT, 612.4), CHAT)?.width).toBe(612);
    expect(panelOf(setPanelWidth(layout, CHAT, 100), CHAT)?.width).toBe(PANEL_LIMITS.minWidth);
    expect(setPanelWidth(layout, CHAT, Number.NaN)).toBe(layout);
    expect(setPanelWidth(layout, CHAT, PANEL_LIMITS.defaultWidth)).toBe(layout);
    expect(setPanelWidth(layout, ROOM, 600)).toBe(layout);
  });
});

describe('prunePanels', () => {
  it('панель исчезнувшего хозяина уходит вместе со страницами, прочие остаются', () => {
    const layout = addPanelPage(withPages(2), ROOM, page(8)).layout;
    const pruned = prunePanels(layout, (owner) => owner.kind === 'room');
    expect(Object.keys(pruned.panels ?? {})).toEqual(['room:r-01']);
  });

  it('все живы — та же ссылка; панелей нет — та же ссылка; ушли все — поля panels нет', () => {
    const layout = withPages(1);
    expect(prunePanels(layout, () => true)).toBe(layout);
    expect(prunePanels(EMPTY, () => false)).toBe(EMPTY);
    expect('panels' in prunePanels(layout, () => false)).toBe(false);
  });

  it('чужой ключ в памяти (не session: и не room:) считается мёртвым', () => {
    const layout: WorkLayout = { ...EMPTY, panels: { 'x:1': { open: true, width: 480, pages: [page(1)], active: 'bp-000001' } } };
    expect(prunePanels(layout, () => true).panels).toBeUndefined();
  });
});

describe('ownerOfPage', () => {
  it('хозяин панели, в которой стоит страница; такой страницы нет — null', () => {
    const layout = addPanelPage(withPages(2), ROOM, page(8)).layout;
    expect(ownerOfPage(layout, 'bp-000002')).toEqual(CHAT);
    expect(ownerOfPage(layout, 'bp-000008')).toEqual(ROOM);
    expect(ownerOfPage(layout, 'bp-nope')).toBeNull();
    expect(ownerOfPage(EMPTY, 'bp-000001')).toBeNull();
  });
});

describe('withServicePanels', () => {
  const KEY = 'session:s-01';
  /** Страница снимка main: с `agentId`, которого в раскладке быть не должно. */
  function snap(n: number, extra: Partial<ServicePageInfo> = {}): ServicePageInfo {
    return { ...page(n), agentId: 'a-1', ...extra };
  }
  function info(pages: ServicePageInfo[], paused = false): ServicePanelInfo {
    return { paused, agentAt: null, pages };
  }
  /** Раскладка с панелью из страниц 1…`count`, активна `active`, закрыта и шириной 500. */
  function closedPanel(count: number, active: number): WorkLayout {
    let layout = withPages(count);
    layout = setPanelOpen(layout, CHAT, false);
    layout = setPanelWidth(layout, CHAT, 500);
    return activatePanelPage(layout, CHAT, page(active).id);
  }

  it('панели нет в раскладке: открыта, ширина по умолчанию, активна первая страница', () => {
    const layout = withServicePanels(EMPTY, { [KEY]: info([snap(1), snap(2)]) });
    expect(layout.panels).toEqual({ [KEY]: { open: true, width: PANEL_LIMITS.defaultWidth, pages: [page(1), page(2)], active: 'bp-000001' } });
  });

  it('панели нет в раскладке: страница из wanted — активна она (последняя из таких)', () => {
    const one = withServicePanels(EMPTY, { [KEY]: info([snap(1), snap(2), snap(3)]) }, new Set(['bp-000002']));
    expect(one.panels?.[KEY]?.active).toBe('bp-000002');
    const two = withServicePanels(EMPTY, { [KEY]: info([snap(1), snap(2), snap(3)]) }, new Set(['bp-000001', 'bp-000002']));
    expect(two.panels?.[KEY]?.active).toBe('bp-000002');
  });

  it('панель была: open и width остаются, страницы и порядок — из снимка, agentId нет, viewport и openedBy перенесены', () => {
    const viewport = { width: 390, height: 844 };
    const layout = withServicePanels(
      closedPanel(2, 1),
      { [KEY]: info([snap(2, { viewport, openedBy: 'agent' }), snap(1, { url: 'http://localhost:9/' }), snap(3)]) },
    );
    const panel = layout.panels?.[KEY];
    expect(panel?.open).toBe(false);
    expect(panel?.width).toBe(500);
    expect(panel?.active).toBe('bp-000001');
    expect(panel?.pages).toEqual([
      { id: 'bp-000002', url: 'http://localhost:3002/', viewport, openedBy: 'agent' },
      { id: 'bp-000001', url: 'http://localhost:9/' },
      page(3),
    ]);
    expect(Object.keys(panel?.pages[1] ?? {})).toEqual(['id', 'url']);
    expect(JSON.stringify(layout)).not.toContain('agentId');
  });

  it('новая страница не из wanted активной не становится и закрытую панель не открывает', () => {
    const layout = withServicePanels(closedPanel(1, 1), { [KEY]: info([snap(1), snap(2)]) }, new Set(['bp-000009']));
    expect(panelOf(layout, CHAT)).toMatchObject({ open: false, active: 'bp-000001' });
  });

  it('новая страница из wanted активна и открывает панель', () => {
    const layout = withServicePanels(closedPanel(1, 1), { [KEY]: info([snap(1), snap(2), snap(3)]) }, new Set(['bp-000002', 'bp-000003']));
    expect(panelOf(layout, CHAT)).toMatchObject({ open: true, width: 500, active: 'bp-000003' });
  });

  it('страница из wanted, уже стоявшая в панели, активной не становится', () => {
    const layout = withServicePanels(closedPanel(2, 1), { [KEY]: info([snap(1), snap(2)]) }, new Set(['bp-000002']));
    expect(panelOf(layout, CHAT)).toMatchObject({ open: false, active: 'bp-000001' });
  });

  it('активная исчезла: активна следующая по прежнему порядку; исчезла последняя — предыдущая; исчезли все прежние — первая страница снимка', () => {
    // withPages(3): активна третья; активной делаем вторую и убираем её
    const second = activatePanelPage(withPages(3), CHAT, 'bp-000002');
    expect(panelOf(withServicePanels(second, { [KEY]: info([snap(1), snap(3)]) }), CHAT)?.active).toBe('bp-000003');
    expect(panelOf(withServicePanels(withPages(3), { [KEY]: info([snap(1), snap(2)]) }), CHAT)?.active).toBe('bp-000002');
    expect(panelOf(withServicePanels(withPages(2), { [KEY]: info([snap(7), snap(8)]) }), CHAT)?.active).toBe('bp-000007');
  });

  it('следующая по прежнему порядку — первая из стоявших после неё, которая осталась в панели', () => {
    const first = activatePanelPage(withPages(4), CHAT, 'bp-000001');
    expect(panelOf(withServicePanels(first, { [KEY]: info([snap(3), snap(4)]) }), CHAT)?.active).toBe('bp-000003');
    const third = activatePanelPage(withPages(4), CHAT, 'bp-000003');
    expect(panelOf(withServicePanels(third, { [KEY]: info([snap(1), snap(2)]) }), CHAT)?.active).toBe('bp-000002');
  });

  it('панели нет в снимке или в ней нет страниц — убрана; панелей не осталось — поля panels нет', () => {
    const both = addPanelPage(withPages(1), ROOM, page(7)).layout;
    const onlyRoom = withServicePanels(both, { 'room:r-01': info([snap(7)]), [KEY]: info([]) });
    expect(Object.keys(onlyRoom.panels ?? {})).toEqual(['room:r-01']);
    const none = withServicePanels(both, {});
    expect('panels' in none).toBe(false);
    expect('panels' in withServicePanels(both, { [KEY]: info([]) })).toBe(false);
  });

  it('ключ, который ownerOfKey не разбирает, пропущен', () => {
    const layout = withServicePanels(EMPTY, { 'bogus:x': info([snap(1)]) });
    expect(layout).toBe(EMPTY);
    expect('panels' in layout).toBe(false);
  });

  it('paused: true из снимка ставит поле, false — снимает', () => {
    const paused = withServicePanels(withPages(1), { [KEY]: info([snap(1)], true) });
    expect(panelOf(paused, CHAT)?.paused).toBe(true);
    const resumed = withServicePanels(paused, { [KEY]: info([snap(1)], false) });
    expect('paused' in (panelOf(resumed, CHAT) ?? {})).toBe(false);
  });

  it('тот же снимок второй раз — та же ссылка; порядок ключей панелей не важен', () => {
    const snapshot = { [KEY]: info([snap(1), snap(2, { viewport: { width: 390, height: 844 } })]) };
    const once = withServicePanels(EMPTY, snapshot);
    expect(withServicePanels(once, snapshot)).toBe(once);
    const two = withServicePanels(once, { 'room:r-01': info([snap(7)]), ...snapshot });
    const reordered = withServicePanels(two, { ...snapshot, 'room:r-01': info([snap(7)]) });
    expect(reordered).toBe(two);
  });

  it('изменился только viewport страницы — новая ссылка', () => {
    const once = withServicePanels(EMPTY, { [KEY]: info([snap(1, { viewport: { width: 390, height: 844 } })]) });
    const changed = withServicePanels(once, { [KEY]: info([snap(1, { viewport: { width: 800, height: 600 } })]) });
    expect(changed).not.toBe(once);
    expect(panelOf(changed, CHAT)?.pages[0]?.viewport).toEqual({ width: 800, height: 600 });
  });
});

describe('панель плана', () => {
  const KEY = 'session:s-01';
  const snapshot = (...numbers: number[]): Record<string, ServicePanelInfo> => ({
    [KEY]: { paused: false, agentAt: null, pages: numbers.map((n) => ({ ...page(n), agentId: null })) },
  });
  /** Раскладка с открытым планом и спрятанным браузером из одной страницы. */
  const planOverBrowser = (): WorkLayout => setPlanOpen(withPages(1), 's-01', true);

  it('открытие плана прячет браузер этой сессии, страницы целы; чужие панели не трогает', () => {
    const before = addPanelPage(withPages(2), ROOM, page(7)).layout;
    const layout = setPlanOpen(before, 's-01', true);
    expect(layout.planPanels).toEqual({ 's-01': { open: true, width: PANEL_LIMITS.defaultWidth } });
    expect(panelOf(layout, CHAT)).toEqual({ ...panelOf(before, CHAT), open: false });
    expect(panelOf(layout, ROOM)).toBe(panelOf(before, ROOM));
  });

  it('открытие браузера любым путём прячет план, ширина плана остаётся', () => {
    const plan = setPlanWidth(planOverBrowser(), 's-01', 600);
    for (const layout of [setPanelOpen(plan, CHAT, true), addPanelPage(plan, CHAT, page(2)).layout]) {
      expect(layout.planPanels).toEqual({ 's-01': { open: false, width: 600 } });
      expect(panelOf(layout, CHAT)?.open).toBe(true);
    }
  });

  it('снимок сервиса: новая панель и своя новая страница прячут план', () => {
    const fresh = withServicePanels(setPlanOpen(EMPTY, 's-01', true), snapshot(1));
    expect(fresh.planPanels?.['s-01']?.open).toBe(false);
    const wanted = withServicePanels(planOverBrowser(), snapshot(1, 2), new Set(['bp-000002']));
    expect(wanted.planPanels?.['s-01']?.open).toBe(false);
  });

  it('снимок сервиса без открытия браузера план не трогает', () => {
    const plan = planOverBrowser();
    expect(withServicePanels(plan, snapshot(1))).toBe(plan);
    expect(withServicePanels(plan, snapshot(1, 2)).planPanels).toBe(plan.planPanels);
    expect(withServicePanels(plan, {}).planPanels).toBe(plan.planPanels);
  });

  it('нечего менять — та же раскладка; ширина не меньше минимальной', () => {
    expect(setPlanOpen(EMPTY, 's-01', false)).toBe(EMPTY);
    const plan = setPlanOpen(EMPTY, 's-01', true);
    expect(setPlanOpen(plan, 's-01', true)).toBe(plan);
    expect(setPlanWidth(EMPTY, 's-01', 500)).toBe(EMPTY);
    expect(setPlanWidth(plan, 's-01', 10).planPanels?.['s-01']?.width).toBe(PANEL_LIMITS.minWidth);
    expect(setPlanWidth(plan, 's-01', Number.NaN)).toBe(plan);
  });

  it('prunePanels убирает план удалённой сессии, последний — вместе с полем', () => {
    const two = setPlanOpen(setPlanOpen(EMPTY, 's-01', true), 's-02', true);
    const one = prunePanels(two, (owner) => owner.kind === 'session' && owner.sessionId === 's-02');
    expect(Object.keys(one.planPanels ?? {})).toEqual(['s-02']);
    expect('planPanels' in prunePanels(one, () => false)).toBe(false);
    expect(prunePanels(two, () => true)).toBe(two);
  });
});
