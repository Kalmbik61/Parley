/**
 * Небольшой терминал сессии, которая пишет агента: только вывод и ввод, без поиска, бросков файлов и тулбара вкладки
 * (`TerminalSurface` привязан к сетке вкладок). Вопрос или просьбу о разрешении человек отвечает прямо здесь.
 */
import '@xterm/xterm/css/xterm.css';
import { useCallback, useEffect, useState } from 'react';
import { refKey, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { openInBrowserTab } from '../browser/store.js';
import { WaitingForTrust } from '../components/WaitingForTrust.js';
import { workKey } from '../lib/tree-order.js';
import { DEFAULT_FONT_FAMILY, DEFAULT_FONT_SIZE, useHostConfigStore } from '../store/config.js';
import { trustCardFor, useConsentsStore } from '../store/consents.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { sanitizePaste } from '../terminal/drop.js';
import { activatePathLink, LinkMenu, type LinkMenuState } from '../terminal/LinkMenu.js';
import { sessionCwd, type TerminalLink } from '../terminal/links.js';
import { useTerminal } from '../terminal/use-terminal.js';
import { xtermTheme } from '../terminal/xterm-themes.js';
import { sessionIn } from './agents-store.js';

export function BuilderTerminal({ bridge, sessionRef, visible }: { bridge: ParleyBridge; sessionRef: SessionRef; visible: boolean }): JSX.Element {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const config = useHostConfigStore(s => s.config);
  const dark = useUiStore(s => s.dark);
  const session = useWorksStore(s => sessionIn(s.entries, sessionRef));
  const trustCardId = useConsentsStore(s => session === undefined ? undefined : trustCardFor(s.cards, sessionRef.projectPath, session.lifecycle, session.provider)?.id);
  const [linkMenu, setLinkMenu] = useState<LinkMenuState | null>(null);
  const onLink = useCallback((link: TerminalLink, event: MouseEvent) => {
    if (!event.metaKey) setLinkMenu({ link, x: event.clientX, y: event.clientY });
    else if (link.kind === 'path') activatePathLink(bridge, link);
    else openInBrowserTab(link.url);
  }, [bridge]);
  const { terminal } = useTerminal({
    bridge,
    ref: sessionRef,
    container,
    visible,
    fontFamily: config?.fontFamily ?? DEFAULT_FONT_FAMILY,
    fontSize: config?.fontSize ?? DEFAULT_FONT_SIZE,
    workKey: workKey(sessionRef.projectPath, sessionRef.workId),
    cwd: session === undefined ? sessionRef.projectPath : sessionCwd(session, sessionRef.projectPath),
    onLink,
    // До запуска подключаться не к чему; после выхода xterm держит последний вывод.
    running: session?.lifecycle === 'active',
  });

  // Пока терминал на экране, сессию человек видит: уведомления о ней не нужны.
  const key = refKey(sessionRef);
  useEffect(() => {
    useUiStore.getState().setSessionVisible(key, visible);
    return () => useUiStore.getState().setSessionVisible(key, false);
  }, [key, visible]);

  // Вставка — чистым текстом, как в поверхности терминала (`sanitizePaste`).
  useEffect(() => {
    if (container === null || terminal === null) return;
    const onPaste = (event: ClipboardEvent): void => {
      const text = event.clipboardData?.getData('text/plain') ?? '';
      if (text === '') return;
      event.preventDefault();
      event.stopPropagation();
      const clean = sanitizePaste(text);
      if (clean !== '') terminal.paste(clean);
    };
    container.addEventListener('paste', onPaste, true);
    return () => container.removeEventListener('paste', onPaste, true);
  }, [container, terminal]);

  return (
    <>
      {trustCardId === undefined ? null : <WaitingForTrust cardId={trustCardId} testId="builder-waiting-for-trust" className="shrink-0" />}
      <div role="group" aria-label={S.parleyAgents.agentStart.terminalLabel} className="h-[min(260px,48vh)] min-w-0 shrink-0 overflow-hidden rounded-xl border border-border p-2"
        style={{ backgroundColor: xtermTheme(dark).background }} data-builder-terminal>
        <div ref={setContainer} className="h-full w-full" />
      </div>
      {linkMenu === null ? null : <LinkMenu bridge={bridge} state={linkMenu} onClose={() => setLinkMenu(null)} />}
    </>
  );
}
