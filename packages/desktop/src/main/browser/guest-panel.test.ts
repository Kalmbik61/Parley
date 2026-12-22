/** Панель гостевой сессии глазами участника (G47b): те же страницы и действия, что у окна, только своей сессии. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session, WebContents } from 'electron';
import { ownerKey } from '../../shared/browser-panels.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { createGuestPanels } from './guest-panel.js';
import type { PageFeedListener } from './page-feed.js';
import type { StoredPage, StoredPanel } from './page-store.js';

const ref = { projectPath: '/synthetic/project', workId: 'work', sessionId: 'guest' };
const WORK = workKeyOf(ref.projectPath, ref.workId);
const OWNER = { kind: 'session', sessionId: 'guest' } as const;
const profile = {} as Session;

function setup(rows: StoredPage[] = [{ id: 'bp-000001', agentId: 't1', url: 'https://site.example/', size: { width: 600, height: 500 } }]) {
  const panels: Record<string, StoredPanel> = { [ownerKey(OWNER)]: { paused: false, pages: rows }, [ownerKey({ kind: 'session', sessionId: 'owner' })]: { paused: false, pages: [{ id: 'bp-ffffff', agentId: 't9', url: 'https://private.example/' }] } };
  const listeners = new Set<PageFeedListener>();
  const releases = vi.fn();
  const contents = { session: profile } as unknown as WebContents;
  const pages = {
    record: vi.fn((workKey: string, pageId: string) => ({ workKey, pageId, visible: pageId === 'bp-000001' }) as never),
    ensureLive: vi.fn(async () => {}),
    live: vi.fn((): WebContents | null => contents),
    stateOf: vi.fn(() => null),
    hold: vi.fn(() => releases),
  };
  const human = { open: vi.fn(() => ({ ok: true }) as const), close: vi.fn(() => ({ ok: true }) as const), command: vi.fn(async () => ({ ok: true }) as const) };
  const profiles = {
    session: vi.fn(async (): Promise<Session | null> => profile),
    current: (): Session | null => profile,
    ownerAllows: () => false,
    allows: vi.fn((_work: string, _session: string, url: string) => url.startsWith('https://site.example/')),
  };
  const panelsOf = createGuestPanels({ store: { panels: () => panels }, pages, human, profiles, screenDpr: () => 2, feed: { subscribe: (listener) => { listeners.add(listener); return () => void listeners.delete(listener); } } });
  return { panels: panelsOf, pages, human, profiles, listeners, contents, releases };
}

describe('панель гостевой сессии для участника', () => {
  let t: ReturnType<typeof setup>;
  beforeEach(() => { t = setup(); });

  it('отказывает сессии без гостевого профиля', async () => {
    t.profiles.session.mockResolvedValue(null);
    await expect(t.panels.open(ref)).rejects.toThrow('no guest browser');
  });

  it('видит только страницы своей сессии и действует только на них', async () => {
    const panel = await t.panels.open(ref);
    expect(panel.pages()).toEqual([{ pageId: 'bp-000001', url: 'https://site.example/', title: '', error: null, size: { width: 600, height: 500 }, mobile: false, shown: true }]);
    expect(panel.contents('bp-ffffff')).toBeNull();
    panel.close('bp-ffffff');
    await panel.revive('bp-ffffff');
    await expect(panel.command('bp-ffffff', { kind: 'reload' })).resolves.toEqual({ ok: false, reason: 'unknown' });
    await expect(panel.resize('bp-ffffff', { width: 1, height: 1, mobile: false })).resolves.toEqual({ ok: false, reason: 'unknown' });
    expect(t.human.close).not.toHaveBeenCalled();
    expect(t.human.command).not.toHaveBeenCalled();
    expect(t.pages.ensureLive).not.toHaveBeenCalled();
  });

  it('гостя чужого профиля участнику не отдаёт', async () => {
    const panel = await t.panels.open(ref);
    expect(panel.contents('bp-000001')).toBe(t.contents);
    t.pages.live.mockReturnValue({ session: {} } as unknown as WebContents);
    expect(panel.contents('bp-000001')).toBeNull();
  });

  it('открывает вкладку и меняет размер действиями окна; размер зажат пределом вьюпорта, DPR — экрана', async () => {
    const panel = await t.panels.open(ref);
    const opened = panel.open('https://site.example/new');
    expect(opened).toMatchObject({ ok: true, pageId: expect.stringMatching(/^bp-[0-9a-f]{6}$/) });
    expect(t.human.open).toHaveBeenCalledWith(WORK, OWNER, { id: (opened as { pageId: string }).pageId, url: 'https://site.example/new' });
    await panel.resize('bp-000001', { width: 4096, height: 4096, mobile: true });
    expect(t.human.command).toHaveBeenCalledWith(WORK, 'bp-000001', { kind: 'viewport', viewport: { width: 3840, height: 2400, mobile: true, dpr: 2 } });
    t.human.open.mockReturnValueOnce({ ok: false, reason: 'limit' } as never);
    expect(panel.open('https://site.example/more')).toEqual({ ok: false, limit: true });
  });

  it('popup смотрящей страницы достаётся участнику, пока он её смотрит; изменения только своей работы', async () => {
    const panel = await t.panels.open(ref);
    const listener = { changed: vi.fn(), popup: vi.fn() };
    const unsubscribe = panel.subscribe(listener);
    const record = { workKey: WORK, pageId: 'bp-000001', owner: OWNER } as never;
    expect(t.panels.popup(record, 'https://site.example/popup')).toBe(false);
    const release = panel.hold('bp-000001');
    expect(t.panels.popup(record, 'https://site.example/popup')).toBe(true);
    expect(listener.popup).toHaveBeenCalledWith('https://site.example/popup');
    // Адрес вне правил гостя остаётся владельцу (G51, N1).
    expect(t.panels.popup(record, 'https://other.example/popup')).toBe(false);
    expect(listener.popup).toHaveBeenCalledOnce();
    release();
    expect(t.releases).toHaveBeenCalledOnce();
    expect(t.panels.popup(record, 'https://site.example/popup')).toBe(false);
    for (const feed of t.listeners) {
      feed.pages({ workKey: 'other', panels: {} });
      feed.pages({ workKey: WORK, panels: {} });
    }
    expect(listener.changed).toHaveBeenCalledOnce();
    unsubscribe();
    expect(t.listeners.size).toBe(0);
  });
});
