import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Camera, Circle, Crosshair, MessageSquarePlus, PencilLine, Square, SquareTerminal, Trash2, X } from 'lucide-react';
import { BrowserIconButton, BrowserModeButton } from '../renderer/browser/BrowserChromeParts.js';
import { PanelIconButton } from '../renderer/browser/devtools/controls.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../renderer/ui/tabs.js';
import { GUEST_ATTACHMENT_MAX_BYTES, type GuestBrowserEvent } from '@parley/protocol/remote';
import type { GuestDraftAttachment } from '../renderer/chat/GuestConversation.js';
import { redactBody, redactSecretsInText, redactUrlsInText, unmaskableJson } from '../shared/redact.js';
import { elementContext, SCREENSHOT_SLOT } from '../shared/context-markdown.js';
import { appI18n, setAppLocale } from '../shared/app-locale.js';
import type { ViewportFraction } from '../shared/browser-types.js';
import { AnnotationEditor } from '../renderer/browser/annotate/AnnotationEditor.js';
import { AnnotationTray } from '../renderer/browser/annotate/AnnotationTray.js';
import { EMPTY_ANNOTATE, useAnnotateStore } from '../renderer/browser/annotate/store.js';
import { addAnnotationsToChat, cancelMark, saveDraft, syncPins, useAnnotateMode } from '../renderer/browser/annotate/use-annotate-mode.js';
import type { ContextDraft, Delivered } from '../renderer/browser/context/deliver.js';
import { createGuestAnnotatePort } from './annotate-port.js';
import type { GuestAdapter, GuestFramePayload } from './platform.js';
import './GuestContext.css';

type Page = { pageId: string; geometryId: string; url?: string };
type Selected = Extract<NonNullable<Extract<GuestBrowserEvent, { type: 'browser.marked' }>['target']>, { kind: 'select' }>;
type Entry = Extract<GuestBrowserEvent, { type: 'browser.diagnostics' }>['entries'][number];
/** Тот же цвет, что у номеров участника на странице (`main/browser/guest-context.ts`). */
const MARK_COLOR = '#7c3aed';
export interface GuestContextProps {
  adapter: GuestAdapter;
  language: 'ru' | 'en';
  page: Page | null;
  frame: GuestFramePayload | null;
  visible?: boolean;
  selecting?: boolean;
  renderChrome?: (tools: ReactNode) => ReactNode;
  /** Слой кадра: в нём лоток и редактор меток; `anchorAt` — доли кадра в пиксели этого слоя. */
  layer?: HTMLElement | null;
  anchorAt?(anchor: ViewportFraction): { left: number; top: number };
  onPickModeChange(enabled: boolean, mode?: 'select' | 'annotate'): void;
  onDraftAttachments(attachments: readonly GuestDraftAttachment[]): void;
}
const words = {
  en: { tools: 'Browser materials', diagnostics: 'Console / Network', closeDiagnostics: 'Close diagnostics', closeMaterial: 'Close material', select: 'Select', annotate: 'Annotate', stopPick: 'Finish selection', takeScreenshot: 'Take screenshot', record: 'Record Console / Network', stop: 'Stop recording', recording: 'Recording Console / Network', private: 'Only selected events will be added. Recording starts when you choose Record.', recordingHint: 'Recording. Only selected events will be added to chat.', body: 'Include body', screenshot: 'Include screenshot', add: 'Add to chat', remove: 'Remove material', failed: 'Could not prepare the material. Select it again.', changed: 'The page or material changed. Select it again.', empty: 'No recorded events', added: 'Material added to the chat draft. Review it there and choose Send.', preparing: 'Adding…', limit: 'No more than 20 annotations — add these to chat or clear them first' },
  ru: { tools: 'Материалы браузера', diagnostics: 'Console / Network', closeDiagnostics: 'Закрыть диагностику', closeMaterial: 'Закрыть материал', select: 'Выбрать элемент', annotate: 'Аннотации', stopPick: 'Закончить выбор', takeScreenshot: 'Сделать снимок', record: 'Записать Console / Network', stop: 'Остановить запись', recording: 'Идёт запись Console / Network', private: 'В чат попадут только выбранные события. Запись начнётся по кнопке «Записать».', recordingHint: 'Идёт запись. В чат попадут только выбранные события.', body: 'Включить тело', screenshot: 'Включить снимок', add: 'Добавить в чат', remove: 'Убрать материал', failed: 'Не удалось подготовить материал. Выберите его повторно.', changed: 'Страница или материал изменились. Выберите повторно.', empty: 'Нет записанных событий', added: 'Материал добавлен в черновик чата. Проверьте его там и нажмите «Отправить».', preparing: 'Добавляем…', limit: 'Не больше 20 аннотаций — добавьте их в чат или очистите' },
};
const same = (a: Page | null, b: Page | null) => !!a && !!b && a.pageId === b.pageId && a.geometryId === b.geometryId;
const safe = (value: string) => redactSecretsInText(redactUrlsInText(value)).replaceAll('{{parley:screenshot}}', '').replaceAll('```', 'ˋˋˋ');
function body(value: string): string {
  return unmaskableJson(value, null) ? '[body omitted: incomplete JSON]' : safe(redactBody(value, null));
}
function markdown(entries: readonly Entry[], bodies: ReadonlySet<string>, screenshot: boolean): string {
  const lines = ['# Browser material'];
  for (const entry of entries) {
    lines.push(`\n## ${entry.kind === 'network' ? 'Network' : 'Console'}`, [entry.method, entry.url, entry.status, entry.durationMs === undefined ? undefined : `${entry.durationMs} ms`].filter(value => value !== undefined).join(' '), safe(entry.text ?? ''));
    if (entry.body !== undefined && bodies.has(entry.id)) lines.push('```text', body(entry.body), '```');
  }
  if (screenshot) lines.push('\n{{parley:screenshot}}');
  return lines.join('\n');
}
/** Кадр или его часть (`crop` — доли кадра) в PNG: номера меток на нём уже нарисованы страницей. */
async function png(frame: GuestFramePayload, crop = { x: 0, y: 0, width: 1, height: 1 }): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(new Blob([frame.payload.slice().buffer], { type: 'image/jpeg' }));
  try {
    const { width, height } = frame.frame;
    const x = Math.max(0, Math.round(crop.x * width)), y = Math.max(0, Math.round(crop.y * height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.min(width - x, Math.round(crop.width * width))); canvas.height = Math.max(1, Math.min(height - y, Math.round(crop.height * height)));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('canvas unavailable');
    context.drawImage(bitmap, -x, -y, width, height);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG unavailable')), 'image/png'));
    if (blob.size > GUEST_ATTACHMENT_MAX_BYTES) throw new Error('PNG too large');
    return new Uint8Array(await blob.arrayBuffer());
  } finally { bitmap.close(); }
}
/** Markdown и снимок одним действием; секреты в тексте человека закрыты, место снимка — только в шапке файла. */
function bundle(name: string, text: string, image: Uint8Array | undefined): GuestDraftAttachment[] {
  const [head = '', ...rest] = redactSecretsInText(redactUrlsInText(text)).split(SCREENSHOT_SLOT);
  const screenshotId = image ? crypto.randomUUID() : undefined;
  const attachments: GuestDraftAttachment[] = [{ name, mime: 'text/plain', attachmentId: crypto.randomUUID(), data: new TextEncoder().encode(image ? head + SCREENSHOT_SLOT + rest.join('') : head + rest.join('')), ...(screenshotId ? { screenshotId } : {}) }];
  if (image && screenshotId) attachments.push({ name: 'browser-screenshot.png', mime: 'image/png', attachmentId: screenshotId, data: image });
  return attachments;
}
/** Material added to the chat draft is immutable data; only the pending marks follow the live page. */
export function GuestContext({ adapter, language, page, frame, visible = true, selecting, renderChrome, layer, anchorAt, onPickModeChange, onDraftAttachments }: GuestContextProps): JSX.Element {
  const copy = words[language];
  if (appI18n.locale !== language) setAppLocale(language);
  const connection = useSyncExternalStore(adapter.subscribeState, adapter.getState);
  const available = connection.status === 'connected' && connection.browser;
  const [mode, setMode] = useState<'select' | 'annotate' | null>(null);
  const [recording, setRecording] = useState(false);
  const [panel, setPanel] = useState<'diagnostics' | 'material' | null>(null);
  const [view, setView] = useState('console');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [selected, setSelected] = useState(new Set<string>());
  const [bodies, setBodies] = useState(new Set<string>());
  const [snapshot, setSnapshot] = useState<GuestFramePayload | null>(null);
  const [screenshot, setScreenshot] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<'failed' | 'changed' | 'added' | 'limit' | null>(null);
  const [annotating, setAnnotating] = useState(false);
  const live = useRef({ page, frame, available, mode, visible, onPickModeChange, onDraftAttachments, entries, selected });
  live.current = { page, frame, available, mode, visible, onPickModeChange, onDraftAttachments, entries, selected };
  const capture = useRef<Page | null>(null);
  const revision = useRef(0);
  const blockedFrame = useRef<GuestFramePayload | null>(null);
  const ready = available && visible && same(page, frame?.frame ?? null) && frame !== blockedFrame.current;

  // Метки живут на странице участника, лоток и редактор — общие с Desktop. Вкладка лотка — страница гостя.
  const tabId = page?.pageId ?? '';
  const urlRef = useRef('');
  urlRef.current = page?.url ?? '';
  const [port] = useState(() => createGuestAnnotatePort({
    adapter,
    page: () => live.current.page,
    stray: () => { const pageId = live.current.page?.pageId; if (pageId) void syncPins(port, pageId, 0); },
  }));
  // Общему циклу вместо id гостя — номер поверхности: после смены геометрии метки перерисовываются, а ключи прежнего
  // документа помечаются пропавшими.
  const surface = useRef({ key: '', id: 0 });
  const surfaceKey = page ? `${page.pageId}/${page.geometryId}` : '';
  if (surface.current.key !== surfaceKey) surface.current = { key: surfaceKey, id: surface.current.id + 1 };
  const surfaceId = page && available && visible ? surface.current.id : null;
  const annotate = useAnnotateStore(store => store.tabs[tabId]) ?? EMPTY_ANNOTATE;
  useEffect(() => port.connect(), [port]);
  useEffect(() => () => useAnnotateStore.setState({ tabs: {} }), [port, available, connection.connectionId]);
  const turnOff = () => {
    setMode(null); live.current.onPickModeChange(false);
    if ((useAnnotateStore.getState().tabs[tabId]?.items.length ?? 0) >= 20) setNotice('limit');
  };
  useAnnotateMode({ bridge: port, tabId, webContentsId: surfaceId, active: mode === 'annotate' && ready, urlRef, off: turnOff });

  const addAnnotations = () => {
    setAnnotating(true); setNotice(null);
    const add = async (draft: ContextDraft): Promise<Delivered> => {
      try {
        const shot = draft.imagePath === null ? null : port.screenshot();
        live.current.onDraftAttachments(bundle(`${draft.kind}-${draft.label}.md`, draft.markdown, shot ? await png(shot) : undefined));
        setNotice('added');
        return 'chat';
      } catch { setNotice('failed'); return 'failed'; }
    };
    void addAnnotationsToChat({ bridge: port, tabId, webContentsId: surfaceId, pageUrl: urlRef.current, viewportNote: null, add })
      .finally(() => setAnnotating(false));
  };
  /** Select, как у владельца: выбранный элемент сразу в черновике, вырезка — из кадра участника. */
  const addElement = async (target: Selected, shot: GuestFramePayload) => {
    // Схема протокола пишет необязательные поля как `string | undefined`; отсутствующие в сообщении так и не приходят.
    const pick = { ...target, url: urlRef.current, imagePath: 'browser-screenshot.png' } as Parameters<typeof elementContext>[0]['pick'];
    const built = elementContext({ pick, viewportNote: null });
    try {
      live.current.onDraftAttachments(bundle(`${built.kind}-${built.label}.md`, built.markdown, await png(shot, target.rect)));
      setNotice('added');
    } catch { setNotice('failed'); }
  };
  const addElementRef = useRef(addElement); addElementRef.current = addElement;
  const editAnnotation = (n: number) => {
    const open = () => { saveDraft(tabId); useAnnotateStore.getState().startEdit(tabId, n); };
    // Положение метки — с прошлой перерисовки, а страницу могли прокрутить.
    if (surfaceId === null) open();
    else void syncPins(port, tabId, surfaceId).then(open);
  };
  const edit = () => { revision.current++; setBusy(false); setNotice(null); };
  const stopCapture = () => {
    const target = capture.current; capture.current = null;
    if (target && adapter.getState().status === 'connected') {
      try { adapter.send({ type: 'browser.capture', ...target, enabled: false }); } catch { /* Disconnection already invalidates the material. */ }
    }
    setRecording(false); setEntries([]); setSelected(new Set()); setBodies(new Set());
  };
  const clear = (changed = false) => {
    edit(); stopCapture(); setMode(null); live.current.onPickModeChange(false);
    setSnapshot(null); setPanel(null); if (changed) setNotice('changed');
  };
  const clearRef = useRef(clear); clearRef.current = clear;
  useEffect(() => {
    clearRef.current();
    return () => { clearRef.current(); };
  }, [adapter, page?.pageId, page?.geometryId, available, connection.connectionId]);
  useEffect(() => {
    if (!visible) { setMode(null); onPickModeChange(false); edit(); capture.current = null; setRecording(false); }
  }, [visible]);
  useEffect(() => { if (selecting === false) setMode(null); }, [selecting]);
  useEffect(() => adapter.subscribe(message => {
    const current = live.current;
    if (message.type === 'browser.error') {
      // A throttled command says nothing about the page: keep the marks and the selection.
      if (message.code === 'rate_limited') return;
      blockedFrame.current = current.frame; clearRef.current(true); return;
    }
    if (message.type === 'browser.state') {
      const active = message.pages.find(value => value.pageId === message.activePageId) ?? null;
      if (!same(current.page, active)) clearRef.current(true);
      return;
    }
    if (!current.available || !same(current.page, 'pageId' in message && 'geometryId' in message ? message as Page : null)) return;
    if (message.type === 'browser.diagnostics' && capture.current) {
      if (!message.enabled) { edit(); stopCapture(); return; }
      if (current.entries.some(entry => current.selected.has(entry.id) && JSON.stringify(entry) !== JSON.stringify(message.entries.find(value => value.id === entry.id)))) edit();
      const ids = new Set(message.entries.map(value => value.id));
      setEntries(message.entries);
      setSelected(previous => new Set([...previous].filter(id => ids.has(id))));
      setBodies(previous => new Set([...previous].filter(id => ids.has(id))));
    }
    if (message.type === 'browser.marked' && message.target?.kind === 'select' && current.mode === 'select' && current.visible && current.frame && same(current.frame.frame, message) && current.frame !== blockedFrame.current) {
      edit(); setMode(null); current.onPickModeChange(false);
      void addElementRef.current(message.target, current.frame);
    }
  }), [adapter]);
  const chooseMode = (value: 'select' | 'annotate') => {
    if (!ready) return;
    edit(); const next = mode === value ? null : value; setMode(next);
    if (next) onPickModeChange(true, next); else onPickModeChange(false);
  };
  const chosen = entries.filter(value => selected.has(value.id));
  const addToChat = async () => {
    if (!ready || (!chosen.length && !(snapshot && screenshot)) || !page) return;
    edit(); setBusy(true); setMode(null); onPickModeChange(false);
    const version = revision.current;
    try {
      const image = screenshot ? await png(snapshot ?? frame!) : undefined;
      if (revision.current !== version) return;
      const screenshotId = image ? crypto.randomUUID() : undefined;
      const attachments: GuestDraftAttachment[] = [{ name: 'browser-material.md', mime: 'text/plain', attachmentId: crypto.randomUUID(), data: new TextEncoder().encode(markdown(chosen, bodies, !!image)),
        ...(screenshotId ? { screenshotId } : {}) }];
      if (image && screenshotId) attachments.push({ name: 'browser-screenshot.png', mime: 'image/png', attachmentId: screenshotId, data: image });
      onDraftAttachments(attachments);
      setSnapshot(null); setSelected(new Set()); setBodies(new Set()); setPanel(null); setBusy(false); setNotice('added');
    } catch { if (revision.current === version) { setNotice('failed'); setBusy(false); } }
  };
  const materialCount = chosen.length + (snapshot ? 1 : 0);
  const tools = <div className="guest-context-tools" role="toolbar" aria-label={copy.tools}>
    <BrowserModeButton label={copy.select} title={copy.select} pressed={mode === 'select'} disabled={!ready} onClick={() => chooseMode('select')}><Crosshair className="size-3.5" aria-hidden="true" /></BrowserModeButton>
    <BrowserModeButton label={copy.annotate} title={copy.annotate} pressed={mode === 'annotate'} disabled={!ready} onClick={() => chooseMode('annotate')}><PencilLine className="size-3.5" aria-hidden="true" /></BrowserModeButton>
    <BrowserIconButton label={copy.takeScreenshot} disabled={!ready} onClick={() => { edit(); setSnapshot(frame); setScreenshot(true); setPanel('material'); }}><Camera className="size-3.5" aria-hidden="true" /></BrowserIconButton>
    <BrowserModeButton label={copy.diagnostics} title={copy.diagnostics} pressed={panel === 'diagnostics'} disabled={!available || !page || !visible} onClick={() => { setNotice(null); setPanel(panel === 'diagnostics' ? null : 'diagnostics'); }}>
      <SquareTerminal className="size-3.5" aria-hidden="true" />
      {entries.length > 0 && <span className="guest-context-count">{entries.length}</span>}
    </BrowserModeButton>
    {recording && <span role="status" aria-label={copy.recording} title={copy.recording} className="guest-context-recording"><Circle className="size-2 fill-current" aria-hidden="true" /></span>}
    {materialCount > 0 && <BrowserModeButton label={`${copy.tools} (${materialCount})`} title={copy.tools} pressed={panel === 'material'} disabled={!ready} onClick={() => { setNotice(null); setPanel(panel === 'material' ? null : 'material'); }}><MessageSquarePlus className="size-3.5" aria-hidden="true" /><span className="guest-context-count">{materialCount}</span></BrowserModeButton>}
  </div>;
  const materialActions = <div className="guest-context-actions">
    <label><input type="checkbox" checked={screenshot} onChange={event => { edit(); setScreenshot(event.target.checked); }} />{copy.screenshot}</label>
    <button type="button" className="guest-context-primary" disabled={!ready || busy || (!chosen.length && !(snapshot && screenshot))} onClick={() => void addToChat()}>{busy ? copy.preparing : copy.add}</button>
    <BrowserIconButton label={copy.remove} disabled={!materialCount} onClick={() => clear()}><Trash2 className="size-3.5" aria-hidden="true" /></BrowserIconButton>
  </div>;
  return <>
    {renderChrome?.(tools) ?? tools}
    <section className="guest-context" aria-label={copy.tools} data-guest-browser-dock data-diagnostics={panel === 'diagnostics' && visible}>
    {panel === 'diagnostics' && visible && <Tabs value={view} onValueChange={setView} className="guest-context-panel guest-context-diagnostics" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setPanel(null); } }}>
      <div className="guest-context-heading">
        <TabsList className="h-6 p-0.5" aria-label={copy.diagnostics}>
          <TabsTrigger className="px-2 py-0.5 text-[11px]" value="console">Console ({entries.filter(entry => entry.kind === 'console').length})</TabsTrigger>
          <TabsTrigger className="px-2 py-0.5 text-[11px]" value="network">Network ({entries.filter(entry => entry.kind === 'network').length})</TabsTrigger>
        </TabsList>
        <div className="guest-context-heading-actions">
          <BrowserModeButton label={recording ? copy.stop : copy.record} title={recording ? copy.stop : copy.record} pressed={recording} disabled={!available || !page || !visible} onClick={() => {
            edit();
            if (recording) { stopCapture(); return; }
            if (!page) return;
            // `page` несёт и адрес вкладки, а команды протокола строгие: в них только геометрия.
            try { capture.current = { pageId: page.pageId, geometryId: page.geometryId }; adapter.send({ type: 'browser.capture', ...capture.current, enabled: true }); setRecording(true); }
            catch { capture.current = null; setNotice('failed'); }
          }}>{recording ? <Square className="size-3 fill-current" aria-hidden="true" /> : <Circle className="size-3 fill-current" aria-hidden="true" />}</BrowserModeButton>
          <PanelIconButton label={copy.closeDiagnostics} onClick={() => setPanel(null)}><X className="size-3.5" aria-hidden="true" /></PanelIconButton>
        </div>
      </div>
      <p className="guest-context-hint">{recording ? copy.recordingHint : copy.private}</p>
      {(['console', 'network'] as const).map(kind => <TabsContent value={kind} key={kind} className="guest-context-events mt-0">
        {!entries.some(entry => entry.kind === kind) && <p>{copy.empty}</p>}
        {entries.filter(entry => entry.kind === kind).map(entry => <div key={entry.id} className="guest-context-event">
          <label><input type="checkbox" checked={selected.has(entry.id)} onChange={event => { edit(); setSelected(previous => { const next = new Set(previous); if (event.target.checked) next.add(entry.id); else next.delete(entry.id); return next; }); setBodies(previous => { const next = new Set(previous); if (event.target.checked) next.add(entry.id); else next.delete(entry.id); return next; }); }} /><span><span className="guest-context-event-meta">{[entry.kind, entry.method, entry.status, entry.durationMs === undefined ? '' : `${entry.durationMs} ms`].join(' ')}</span> {entry.url} {safe(entry.text ?? '')}</span></label>
          {selected.has(entry.id) && entry.body !== undefined && <><label><input aria-label={`${copy.body} ${entry.id}`} type="checkbox" checked={bodies.has(entry.id)} onChange={event => { edit(); setBodies(previous => { const next = new Set(previous); if (event.target.checked) next.add(entry.id); else next.delete(entry.id); return next; }); }} />{copy.body}</label>{bodies.has(entry.id) && <pre>{body(entry.body)}</pre>}</>}
        </div>)}
      </TabsContent>)}
      {materialActions}
    </Tabs>}
    {panel === 'material' && visible && <div className="guest-context-panel guest-context-material" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setPanel(null); } }}>
      <div className="guest-context-heading"><strong>{copy.tools} ({materialCount})</strong><PanelIconButton label={copy.closeMaterial} onClick={() => setPanel(null)}><X className="size-3.5" aria-hidden="true" /></PanelIconButton></div>
      {materialActions}
    </div>}
    {notice && visible && <p className="guest-context-notice" role="status">{copy[notice]}</p>}
  </section>
    {layer && visible && createPortal(<>
      {annotate.editing === null ? null : <AnnotationEditor
        key={`${annotate.editing.n}:${annotate.editing.isNew ? 'new' : 'edit'}`}
        n={annotate.editing.n}
        draft={annotate.editing.draft}
        anchor={anchorAt?.(annotate.editing.anchor) ?? { left: 0, top: 0 }}
        container={layer}
        onDraft={text => useAnnotateStore.getState().setDraft(tabId, text)}
        onSave={() => useAnnotateStore.getState().save(tabId)}
        onDelete={() => {
          const editing = useAnnotateStore.getState().tabs[tabId]?.editing ?? null;
          if (editing === null) return;
          if (editing.isNew) void cancelMark(port, tabId, surfaceId);
          else useAnnotateStore.getState().remove(tabId, editing.n);
        }}
        onCancel={() => void cancelMark(port, tabId, surfaceId)}
      />}
      {annotate.items.length === 0 ? null : <AnnotationTray
        items={annotate.items}
        color={MARK_COLOR}
        collapsed={annotate.collapsed}
        busy={annotating || !ready}
        onToggle={() => useAnnotateStore.getState().setCollapsed(tabId, !annotate.collapsed)}
        onEdit={editAnnotation}
        onDelete={n => { saveDraft(tabId); useAnnotateStore.getState().remove(tabId, n); }}
        onClear={() => { saveDraft(tabId); useAnnotateStore.getState().clear(tabId); }}
        onAddToChat={addAnnotations}
      />}
    </>, layer)}
  </>;
}
