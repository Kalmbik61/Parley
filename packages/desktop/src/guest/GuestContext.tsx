import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Camera, Circle, Crosshair, PencilLine, Square, SquareTerminal } from 'lucide-react';
import { BrowserIconButton, BrowserModeButton } from '../renderer/browser/BrowserChromeParts.js';
import { DevtoolsPanel } from '../renderer/browser/devtools/DevtoolsPanel.js';
import { EMPTY_DEVTOOLS, useDevtoolsStore } from '../renderer/browser/devtools/store.js';
import { createPageContextActions } from '../renderer/browser/context/actions.js';
import { GUEST_ATTACHMENT_MAX_BYTES, type GuestBrowserEvent } from '@parley/protocol/remote';
import type { GuestDraftAttachment } from '../renderer/chat/GuestConversation.js';
import { redactSecretsInText, redactUrlsInText } from '../shared/redact.js';
import { elementContext, SCREENSHOT_SLOT } from '../shared/context-markdown.js';
import { appI18n, setAppLocale } from '../shared/app-locale.js';
import type { ViewportFraction } from '../shared/browser-types.js';
import type { ConsoleEntry, NetworkEntry } from '../shared/browser-devtools.js';
import { DEVTOOLS_PANEL } from '../shared/ui-types.js';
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
  en: { tools: 'Browser materials', diagnostics: 'Console / Network', select: 'Select', annotate: 'Annotate', takeScreenshot: 'Take screenshot', record: 'Record Console / Network', stop: 'Stop recording', recording: 'Recording Console / Network', private: 'Recording starts when you choose Record. Only what you add goes to chat.', recordingHint: 'Recording. Only what you add goes to chat.', failed: 'Could not prepare the material. Select it again.', changed: 'The page changed. Record or select again.', added: 'Material added to the chat draft. Review it there and choose Send.', limit: 'No more than 20 annotations — add these to chat or clear them first' },
  ru: { tools: 'Материалы браузера', diagnostics: 'Console / Network', select: 'Выбрать элемент', annotate: 'Аннотации', takeScreenshot: 'Сделать снимок', record: 'Записать Console / Network', stop: 'Остановить запись', recording: 'Идёт запись Console / Network', private: 'Запись начнётся по кнопке «Записать». В чат попадёт только то, что вы добавите.', recordingHint: 'Идёт запись. В чат попадёт только то, что вы добавите.', failed: 'Не удалось подготовить материал. Выберите его повторно.', changed: 'Страница изменилась. Запишите или выберите повторно.', added: 'Материал добавлен в черновик чата. Проверьте его там и нажмите «Отправить».', limit: 'Не больше 20 аннотаций — добавьте их в чат или очистите' },
};
const same = (a: Page | null, b: Page | null) => !!a && !!b && a.pageId === b.pageId && a.geometryId === b.geometryId;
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
/** Material added to the chat draft is immutable data; only the pending marks and the log follow the live page. */
export function GuestContext({ adapter, language, page, frame, visible = true, selecting, renderChrome, layer, anchorAt, onPickModeChange, onDraftAttachments }: GuestContextProps): JSX.Element {
  const copy = words[language];
  if (appI18n.locale !== language) setAppLocale(language);
  const connection = useSyncExternalStore(adapter.subscribeState, adapter.getState);
  const available = connection.status === 'connected' && connection.browser;
  const [mode, setMode] = useState<'select' | 'annotate' | null>(null);
  const [recording, setRecording] = useState(false);
  const [notice, setNotice] = useState<'failed' | 'changed' | 'added' | 'limit' | null>(null);
  const [annotating, setAnnotating] = useState(false);
  const live = useRef({ page, frame, available, mode, visible, onPickModeChange, onDraftAttachments });
  live.current = { page, frame, available, mode, visible, onPickModeChange, onDraftAttachments };
  const capture = useRef<Page | null>(null);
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
  useEffect(() => () => { useAnnotateStore.setState({ tabs: {} }); useDevtoolsStore.setState({ tabs: {} }); }, [port, available, connection.connectionId]);
  const turnOff = () => {
    setMode(null); live.current.onPickModeChange(false);
    if ((useAnnotateStore.getState().tabs[tabId]?.items.length ?? 0) >= 20) setNotice('limit');
  };
  useAnnotateMode({ bridge: port, tabId, webContentsId: surfaceId, active: mode === 'annotate' && ready, urlRef, off: turnOff });

  /** Файл-контекст владельца — в черновик участника; снимок — кадр с номерами меток. */
  const add = async (draft: ContextDraft): Promise<Delivered> => {
    try {
      const shot = draft.imagePath === null ? null : port.screenshot();
      live.current.onDraftAttachments(bundle(`${draft.kind}-${draft.label}.md`, draft.markdown, shot ? await png(shot) : undefined));
      setNotice('added');
      return 'chat';
    } catch { setNotice('failed'); return 'failed'; }
  };
  const addAnnotations = () => {
    setAnnotating(true); setNotice(null);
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
  const devtools = useDevtoolsStore(store => store.tabs[tabId]) ?? EMPTY_DEVTOOLS;
  const recorded = devtools.console.length + devtools.network.length;
  const open = devtools.open && visible && !!page;
  const [height, setHeight] = useState(() => Math.max(DEVTOOLS_PANEL.minHeight, Math.min(320, Math.round(window.innerHeight * .4))));
  // Та же кнопка «Add to chat» и тот же Markdown, что у владельца.
  const actions = createPageContextActions({
    bridge: port, webContentsId: () => surfaceId, pageUrl: () => urlRef.current,
    devtools: () => useDevtoolsStore.getState().tabs[tabId] ?? EMPTY_DEVTOOLS, add,
  });
  const editAnnotation = (n: number) => {
    const open = () => { saveDraft(tabId); useAnnotateStore.getState().startEdit(tabId, n); };
    // Положение метки — с прошлой перерисовки, а страницу могли прокрутить.
    if (surfaceId === null) open();
    else void syncPins(port, tabId, surfaceId).then(open);
  };
  const stopCapture = () => {
    const target = capture.current; capture.current = null;
    if (target && adapter.getState().status === 'connected') {
      try { adapter.send({ type: 'browser.capture', ...target, enabled: false }); } catch { /* Disconnection already invalidates the material. */ }
    }
    setRecording(false);
    // Запись одна, а вкладка к этому мигу могла смениться: журналы участника чистятся все.
    const log = useDevtoolsStore.getState();
    for (const id of Object.keys(log.tabs)) log.clear(id);
  };
  const clear = (changed = false) => {
    setNotice(null); stopCapture(); setMode(null); live.current.onPickModeChange(false);
    if (changed) setNotice('changed');
  };
  const clearRef = useRef(clear); clearRef.current = clear;
  useEffect(() => {
    clearRef.current();
    return () => { clearRef.current(); };
  }, [adapter, page?.pageId, page?.geometryId, available, connection.connectionId]);
  useEffect(() => {
    if (!visible) { setMode(null); onPickModeChange(false); setNotice(null); capture.current = null; setRecording(false); }
  }, [visible]);
  useEffect(() => { if (selecting === false) setMode(null); }, [selecting]);
  useEffect(() => adapter.subscribe(message => {
    const current = live.current;
    if (message.type === 'browser.error') {
      // A throttled or refused command says nothing about the page: keep the marks, the selection, the recording and the frame.
      if (message.code === 'rate_limited' || message.code === 'bad_request') return;
      blockedFrame.current = current.frame; clearRef.current(true); return;
    }
    if (message.type === 'browser.state') {
      const active = message.pages.find(value => value.pageId === message.activePageId) ?? null;
      // With no page on screen nothing was lost.
      if (!same(current.page, active)) clearRef.current(current.page !== null);
      return;
    }
    if (!current.available || !same(current.page, 'pageId' in message && 'geometryId' in message ? message as Page : null)) return;
    if (message.type === 'browser.diagnostics' && capture.current) {
      if (!message.enabled) { stopCapture(); return; }
      useDevtoolsStore.getState().batch(message.pageId, {
        webContentsId: 0, capture: 'on', reset: false, epoch: message.epoch,
        // Схема протокола повторяет формы записей Desktop.
        console: message.console as ConsoleEntry[], network: message.network as NetworkEntry[],
      });
    }
    if (message.type === 'browser.marked' && message.target?.kind === 'select' && current.mode === 'select' && current.visible && current.frame && same(current.frame.frame, message) && current.frame !== blockedFrame.current) {
      setMode(null); current.onPickModeChange(false);
      void addElementRef.current(message.target, current.frame);
    }
  }), [adapter]);
  const chooseMode = (value: 'select' | 'annotate') => {
    if (!ready) return;
    setNotice(null); const next = mode === value ? null : value; setMode(next);
    if (next) onPickModeChange(true, next); else onPickModeChange(false);
  };
  const takeScreenshot = async () => {
    if (!ready || !frame) return;
    setNotice(null);
    try {
      onDraftAttachments([{ name: 'browser-screenshot.png', mime: 'image/png', attachmentId: crypto.randomUUID(), data: await png(frame) }]);
      setNotice('added');
    } catch { setNotice('failed'); }
  };
  const toggleRecording = () => {
    setNotice(null);
    if (recording) { stopCapture(); return; }
    if (!page) return;
    // `page` несёт и адрес вкладки, а команды протокола строгие: в них только геометрия.
    try { capture.current = { pageId: page.pageId, geometryId: page.geometryId }; adapter.send({ type: 'browser.capture', ...capture.current, enabled: true }); setRecording(true); }
    catch { capture.current = null; setNotice('failed'); }
  };
  const tools = <div className="guest-context-tools" role="toolbar" aria-label={copy.tools}>
    <BrowserModeButton label={copy.select} title={copy.select} pressed={mode === 'select'} disabled={!ready} onClick={() => chooseMode('select')}><Crosshair className="size-3.5" aria-hidden="true" /></BrowserModeButton>
    <BrowserModeButton label={copy.annotate} title={copy.annotate} pressed={mode === 'annotate'} disabled={!ready} onClick={() => chooseMode('annotate')}><PencilLine className="size-3.5" aria-hidden="true" /></BrowserModeButton>
    <BrowserIconButton label={copy.takeScreenshot} disabled={!ready} onClick={() => void takeScreenshot()}><Camera className="size-3.5" aria-hidden="true" /></BrowserIconButton>
    <BrowserModeButton label={copy.diagnostics} title={copy.diagnostics} pressed={open} disabled={!available || !page || !visible} onClick={() => { setNotice(null); useDevtoolsStore.getState().toggle(tabId); }}>
      <SquareTerminal className="size-3.5" aria-hidden="true" />
      {recorded > 0 && <span className="guest-context-count">{recorded}</span>}
    </BrowserModeButton>
    {recording && <span role="status" aria-label={copy.recording} title={copy.recording} className="guest-context-recording"><Circle className="size-2 fill-current" aria-hidden="true" /></span>}
  </div>;
  return <>
    {renderChrome?.(tools) ?? tools}
    <section className="guest-context" aria-label={copy.tools} data-guest-browser-dock data-diagnostics={open}>
    {open && <div className="guest-context-diagnostics" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); useDevtoolsStore.getState().hide(tabId); } }}>
      {/* Строка есть всегда: иначе страница прыгает в миг включения записи. */}
      <p className="guest-context-hint">{recording ? copy.recordingHint : copy.private}</p>
      <DevtoolsPanel
        tabId={tabId} webContentsId={surfaceId} pageUrl={urlRef.current} bridge={port}
        height={height} maxHeight={Math.max(DEVTOOLS_PANEL.minHeight, Math.round(window.innerHeight * .6))} onResize={setHeight}
        // Захват участника всегда «on»: подсказки с «Reload» у панели не бывает.
        onReload={() => {}}
        onClear={() => useDevtoolsStore.getState().clear(tabId)}
        onAddConsoleToChat={actions.console} onAddRequestToChat={actions.request} onAddErrorsToChat={actions.errors}
        preserveToggle={false}
        headerActions={<BrowserModeButton label={recording ? copy.stop : copy.record} title={recording ? copy.stop : copy.record} pressed={recording} disabled={!available || !page || !visible} onClick={toggleRecording}>
          {recording ? <Square className="size-3 fill-current" aria-hidden="true" /> : <Circle className="size-3 fill-current" aria-hidden="true" />}
        </BrowserModeButton>}
      />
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
