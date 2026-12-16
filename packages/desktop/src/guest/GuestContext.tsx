import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Camera, Circle, Crosshair, MessageSquarePlus, PencilLine, Square, SquareTerminal, Trash2, X } from 'lucide-react';
import { BrowserIconButton, BrowserModeButton } from '../renderer/browser/BrowserChromeParts.js';
import { PanelIconButton } from '../renderer/browser/devtools/controls.js';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../renderer/ui/tabs.js';
import { GUEST_ATTACHMENT_MAX_BYTES, type GuestBrowserEvent } from '@parley/protocol/remote';
import type { GuestDraftAttachment } from '../renderer/chat/GuestConversation.js';
import { redactBody, redactSecretsInText, redactUrlsInText, unmaskableJson } from '../shared/redact.js';
import type { GuestAdapter, GuestFramePayload } from './platform.js';
import './GuestContext.css';

type Page = { pageId: string; geometryId: string };
type Element = Extract<GuestBrowserEvent, { type: 'browser.element' }>;
type Entry = Extract<GuestBrowserEvent, { type: 'browser.diagnostics' }>['entries'][number];
type Mark = Element & { comment: string };
export interface GuestContextProps {
  adapter: GuestAdapter;
  language: 'ru' | 'en';
  page: Page | null;
  frame: GuestFramePayload | null;
  visible?: boolean;
  selecting?: boolean;
  renderChrome?: (tools: ReactNode) => ReactNode;
  onPickModeChange(enabled: boolean, mode?: 'select' | 'annotate'): void;
  onDraftAttachments(attachments: readonly GuestDraftAttachment[]): void;
}
const words = {
  en: { tools: 'Browser materials', diagnostics: 'Console / Network', closeDiagnostics: 'Close diagnostics', closeMaterial: 'Close material', select: 'Select', annotate: 'Annotate', stopPick: 'Finish selection', takeScreenshot: 'Take screenshot', record: 'Record Console / Network', stop: 'Stop recording', recording: 'Recording Console / Network', private: 'Only selected events will be added. Recording starts when you choose Record.', recordingHint: 'Recording. Only selected events will be added to chat.', comment: 'Comment', removeMark: 'Remove mark', body: 'Include body', screenshot: 'Include screenshot', preview: 'Preview material', title: 'Browser material preview', recipients: 'The Workspace owner and agent will receive exactly this material when you send the chat draft.', confirm: 'I checked the material visible to the owner and agent', add: 'Add to chat draft', close: 'Close preview', remove: 'Remove material', failed: 'Could not prepare the material. Select it again.', changed: 'The page or material changed. Select it again.', image: 'Screenshot with numbered marks', empty: 'No recorded events', added: 'Material added to the chat draft. Review it there and choose Send.', preparing: 'Preparing preview…' },
  ru: { tools: 'Материалы браузера', diagnostics: 'Console / Network', closeDiagnostics: 'Закрыть диагностику', closeMaterial: 'Закрыть материал', select: 'Выбрать элемент', annotate: 'Аннотации', stopPick: 'Закончить выбор', takeScreenshot: 'Сделать снимок', record: 'Записать Console / Network', stop: 'Остановить запись', recording: 'Идёт запись Console / Network', private: 'В чат попадут только выбранные события. Запись начнётся по кнопке «Записать».', recordingHint: 'Идёт запись. В чат попадут только выбранные события.', comment: 'Комментарий', removeMark: 'Убрать метку', body: 'Включить тело', screenshot: 'Включить снимок', preview: 'Предпросмотр материала', title: 'Предпросмотр материала браузера', recipients: 'Владелец Workspace и агент получат ровно этот материал после отправки черновика в чате.', confirm: 'Я проверил материал, который увидят владелец и агент', add: 'Добавить в черновик чата', close: 'Закрыть предпросмотр', remove: 'Убрать материал', failed: 'Не удалось подготовить материал. Выберите его повторно.', changed: 'Страница или материал изменились. Выберите повторно.', image: 'Снимок с пронумерованными метками', empty: 'Нет записанных событий', added: 'Материал добавлен в черновик чата. Проверьте его там и нажмите «Отправить».', preparing: 'Готовим предпросмотр…' },
};
const same = (a: Page | null, b: Page | null) => !!a && !!b && a.pageId === b.pageId && a.geometryId === b.geometryId;
const safe = (value: string) => redactSecretsInText(redactUrlsInText(value)).replaceAll('{{parley:screenshot}}', '').replaceAll('```', 'ˋˋˋ');
function body(value: string): string {
  return unmaskableJson(value, null) ? '[body omitted: incomplete JSON]' : safe(redactBody(value, null));
}
function markdown(marks: readonly Mark[], entries: readonly Entry[], bodies: ReadonlySet<string>, screenshot: boolean): string {
  const lines = ['# Browser material'];
  for (const [index, mark] of marks.entries()) lines.push(`\n## ${index + 1}. ${safe(mark.selector)}`, safe(mark.text), safe(mark.comment));
  for (const entry of entries) {
    lines.push(`\n## ${entry.kind === 'network' ? 'Network' : 'Console'}`, [entry.method, entry.url, entry.status, entry.durationMs === undefined ? undefined : `${entry.durationMs} ms`].filter(value => value !== undefined).join(' '), safe(entry.text ?? ''));
    if (entry.body !== undefined && bodies.has(entry.id)) lines.push('```text', body(entry.body), '```');
  }
  if (screenshot) lines.push('\n{{parley:screenshot}}');
  return lines.join('\n');
}
async function png(frame: GuestFramePayload, marks: readonly Mark[]): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(new Blob([frame.payload.slice().buffer], { type: 'image/jpeg' }));
  try {
    const canvas = document.createElement('canvas');
    canvas.width = frame.frame.width; canvas.height = frame.frame.height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('canvas unavailable');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    context.lineWidth = 2; context.strokeStyle = '#dc2626'; context.font = 'bold 14px sans-serif'; context.textAlign = 'center'; context.textBaseline = 'middle';
    marks.forEach((mark, index) => {
      context.strokeRect(mark.rect.x, mark.rect.y, mark.rect.width, mark.rect.height);
      const x = Math.max(12, Math.min(canvas.width - 12, mark.x)), y = Math.max(12, Math.min(canvas.height - 12, mark.y));
      context.fillStyle = '#dc2626'; context.beginPath(); context.arc(x, y, 11, 0, Math.PI * 2); context.fill();
      context.fillStyle = '#ffffff'; context.fillText(String(index + 1), x, y);
    });
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG unavailable')), 'image/png'));
    if (blob.size > GUEST_ATTACHMENT_MAX_BYTES) throw new Error('PNG too large');
    return new Uint8Array(await blob.arrayBuffer());
  } finally { bitmap.close(); }
}
function PreviewImage({ data, label }: { data: Uint8Array; label: string }): JSX.Element {
  const [url, setUrl] = useState<string>();
  useEffect(() => { const value = URL.createObjectURL(new Blob([data.slice().buffer], { type: 'image/png' })); setUrl(value); return () => URL.revokeObjectURL(value); }, [data]);
  return <>{url && <img src={url} alt={label} />}</>;
}

/** A draft keeps a live validity check; moving it to chat does not make an old page current. */
export function GuestContext({ adapter, language, page, frame, visible = true, selecting, renderChrome, onPickModeChange, onDraftAttachments }: GuestContextProps): JSX.Element {
  const copy = words[language];
  const connection = useSyncExternalStore(adapter.subscribeState, adapter.getState);
  const available = connection.status === 'connected' && connection.browser;
  const [mode, setMode] = useState<'select' | 'annotate' | null>(null);
  const [recording, setRecording] = useState(false);
  const [panel, setPanel] = useState<'diagnostics' | 'material' | null>(null);
  const [view, setView] = useState('console');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [selected, setSelected] = useState(new Set<string>());
  const [bodies, setBodies] = useState(new Set<string>());
  const [marks, setMarks] = useState<Mark[]>([]);
  const [snapshot, setSnapshot] = useState<GuestFramePayload | null>(null);
  const [screenshot, setScreenshot] = useState(true);
  const [preview, setPreview] = useState<readonly GuestDraftAttachment[] | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<'failed' | 'changed' | 'added' | null>(null);
  const live = useRef({ page, frame, available, mode, visible, onPickModeChange, entries, selected });
  live.current = { page, frame, available, mode, visible, onPickModeChange, entries, selected };
  const capture = useRef<Page | null>(null);
  const diagnosticIds = useRef(new Set<string>());
  const targetEpoch = useRef(0);
  const revision = useRef(0);
  const blockedFrame = useRef<GuestFramePayload | null>(null);
  const ready = available && visible && same(page, frame?.frame ?? null) && frame !== blockedFrame.current;
  const edit = () => { revision.current++; setPreview(null); setConfirmed(false); setBusy(false); setNotice(null); };
  const stopCapture = () => {
    const target = capture.current; capture.current = null;
    if (target && adapter.getState().status === 'connected') {
      try { adapter.send({ type: 'browser.capture', ...target, enabled: false }); } catch { /* Disconnection already invalidates the material. */ }
    }
    setRecording(false); setEntries([]); setSelected(new Set()); setBodies(new Set()); diagnosticIds.current.clear();
  };
  const clear = (changed = false) => {
    targetEpoch.current++; edit(); stopCapture(); setMode(null); live.current.onPickModeChange(false);
    setMarks([]); setSnapshot(null); setPanel(null); if (changed) setNotice('changed');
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
    if (message.type === 'browser.error') { blockedFrame.current = current.frame; clearRef.current(true); return; }
    if (message.type === 'browser.state') {
      const active = message.pages.find(value => value.pageId === message.activePageId) ?? null;
      if (!same(current.page, active)) clearRef.current(true);
      return;
    }
    if (!current.available || !same(current.page, 'pageId' in message && 'geometryId' in message ? message as Page : null)) return;
    if (message.type === 'browser.diagnostics' && capture.current) {
      if (!message.enabled) { edit(); stopCapture(); return; }
      if (current.entries.some(entry => current.selected.has(entry.id) && JSON.stringify(entry) !== JSON.stringify(message.entries.find(value => value.id === entry.id)))) edit();
      diagnosticIds.current = new Set(message.entries.map(value => value.id));
      setEntries(message.entries);
      setSelected(previous => new Set([...previous].filter(id => diagnosticIds.current.has(id))));
      setBodies(previous => new Set([...previous].filter(id => diagnosticIds.current.has(id))));
    }
    if (message.type === 'browser.element' && current.mode && current.visible && same(current.frame?.frame ?? null, message) && current.frame !== blockedFrame.current) {
      edit(); setSnapshot(current.frame); setPanel('material');
      setMarks(previous => current.mode === 'select' ? [{ ...message, comment: '' }] : [...previous, { ...message, comment: '' }].slice(0, 16));
      if (current.mode === 'select') { setMode(null); current.onPickModeChange(false); }
    }
  }), [adapter]);
  const chooseMode = (value: 'select' | 'annotate') => {
    if (!ready) return;
    edit(); const next = mode === value ? null : value; setMode(next);
    if (next) onPickModeChange(true, next); else onPickModeChange(false);
  };
  const chosen = entries.filter(value => selected.has(value.id));
  const prepare = async () => {
    if (!ready || (!marks.length && !chosen.length && !(snapshot && screenshot)) || !page) return;
    edit(); setBusy(true); setMode(null); onPickModeChange(false);
    const version = revision.current, epoch = targetEpoch.current, target = { ...page }, connectionId = connection.connectionId;
    const ids = chosen.map(value => value.id);
    const isCurrent = () => {
      const state = adapter.getState();
      return targetEpoch.current === epoch && state.status === 'connected' && state.browser && state.connectionId === connectionId && same(live.current.page, target) && ids.every(id => diagnosticIds.current.has(id));
    };
    try {
      const image = screenshot ? await png(snapshot ?? frame!, marks) : undefined;
      if (revision.current !== version || !isCurrent()) return;
      const screenshotId = image ? crypto.randomUUID() : undefined;
      const attachments: GuestDraftAttachment[] = [{ name: 'browser-material.md', mime: 'text/plain', attachmentId: crypto.randomUUID(), data: new TextEncoder().encode(markdown(marks, chosen, bodies, !!image)), isCurrent,
        ...(screenshotId ? { screenshotId } : {}) }];
      if (image && screenshotId) attachments.push({ name: 'browser-screenshot.png', mime: 'image/png', attachmentId: screenshotId, data: image, isCurrent });
      setPreview(attachments);
    } catch { if (revision.current === version) setNotice('failed'); }
    finally { if (revision.current === version) setBusy(false); }
  };
  const materialCount = marks.length + chosen.length + (snapshot && !marks.length ? 1 : 0);
  const tools = <div className="guest-context-tools" role="toolbar" aria-label={copy.tools}>
    <BrowserModeButton label={copy.select} title={copy.select} pressed={mode === 'select'} disabled={!ready} onClick={() => chooseMode('select')}><Crosshair className="size-3.5" aria-hidden="true" /></BrowserModeButton>
    <BrowserModeButton label={copy.annotate} title={copy.annotate} pressed={mode === 'annotate'} disabled={!ready} onClick={() => chooseMode('annotate')}><PencilLine className="size-3.5" aria-hidden="true" /></BrowserModeButton>
    <BrowserIconButton label={copy.takeScreenshot} disabled={!ready} onClick={() => { edit(); setSnapshot(frame); setScreenshot(true); setPanel('material'); }}><Camera className="size-3.5" aria-hidden="true" /></BrowserIconButton>
    <BrowserModeButton label={copy.diagnostics} title={copy.diagnostics} pressed={panel === 'diagnostics'} disabled={!available || !page || !visible} onClick={() => setPanel(panel === 'diagnostics' ? null : 'diagnostics')}>
      <SquareTerminal className="size-3.5" aria-hidden="true" />
      {entries.length > 0 && <span className="guest-context-count">{entries.length}</span>}
    </BrowserModeButton>
    {recording && <span role="status" aria-label={copy.recording} title={copy.recording} className="guest-context-recording"><Circle className="size-2 fill-current" aria-hidden="true" /></span>}
    {materialCount > 0 && <BrowserModeButton label={`${copy.tools} (${materialCount})`} title={copy.tools} pressed={panel === 'material'} disabled={!ready} onClick={() => setPanel(panel === 'material' ? null : 'material')}><MessageSquarePlus className="size-3.5" aria-hidden="true" /><span className="guest-context-count">{materialCount}</span></BrowserModeButton>}
  </div>;
  const materialActions = <div className="guest-context-actions">
    <label><input type="checkbox" checked={screenshot} onChange={event => { edit(); setScreenshot(event.target.checked); }} />{copy.screenshot}</label>
    <button type="button" className="guest-context-primary" disabled={!ready || busy || (!marks.length && !chosen.length && !(snapshot && screenshot))} onClick={() => void prepare()}>{busy ? copy.preparing : copy.preview}</button>
    <BrowserIconButton label={copy.remove} disabled={!materialCount && !preview} onClick={() => clear()}><Trash2 className="size-3.5" aria-hidden="true" /></BrowserIconButton>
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
            try { capture.current = { ...page }; adapter.send({ type: 'browser.capture', ...page, enabled: true }); setRecording(true); }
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
      <div className="guest-context-marks">{marks.map((mark, index) => <div className="guest-context-mark" key={index}>
        <div className="guest-context-mark-heading"><strong>{index + 1}. {safe(mark.text)}</strong><PanelIconButton label={`${copy.removeMark} ${index + 1}`} onClick={() => { edit(); setMarks(previous => previous.filter((_, at) => at !== index)); }}><Trash2 className="size-3" aria-hidden="true" /></PanelIconButton></div>
        <code>{safe(mark.selector)}</code>
        <label>{copy.comment} {index + 1}<input aria-label={`${copy.comment} ${index + 1}`} maxLength={500} value={mark.comment} onChange={event => { edit(); setMarks(previous => previous.map((value, at) => at === index ? { ...value, comment: event.target.value } : value)); }} /></label>
      </div>)}</div>
      {materialActions}
    </div>}
    {notice && visible && <p className="guest-context-notice" role="status">{copy[notice]}</p>}
    {preview && visible && <div role="dialog" aria-label={copy.title} className="guest-context-panel guest-context-preview" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); edit(); } }}>
      <div className="guest-context-heading"><strong>{copy.title}</strong><PanelIconButton label={copy.close} onClick={edit}><X className="size-3.5" aria-hidden="true" /></PanelIconButton></div>
      <div className="guest-context-preview-content"><p>{copy.recipients}</p><pre>{new TextDecoder().decode(preview[0]!.data).replaceAll('{{parley:screenshot}}', '')}</pre>
        {preview[1] && <PreviewImage data={preview[1].data} label={copy.image} />}
      </div>
      <div className="guest-context-preview-footer"><label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />{copy.confirm}</label>
      <div className="guest-context-toolbar"><button type="button" disabled={!confirmed} onClick={() => {
        if (!confirmed || !preview.every(value => value.isCurrent?.())) { clear(true); return; }
        onDraftAttachments(preview); setPreview(null); setConfirmed(false); setNotice('added');
      }}>{copy.add}</button></div></div>
    </div>}
  </section></>;
}
