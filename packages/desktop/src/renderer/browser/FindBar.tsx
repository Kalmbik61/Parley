/**
 * Полоса поиска по странице вкладки браузера (кусок 9.2b, спека 9.6, 12.5): ⌘F в странице.
 * Ищет main (`browser.find` → `findInPage` гостя) — у рендерера программного доступа к странице
 * нет (спека 12.2). Ввод ищет сразу, Enter / ⇧Enter — следующее и предыдущее, счётчик
 * `active/matches`; Esc и × снимают подсветку (`stopFind`) и закрывают полосу.
 *
 * Отказ `find` и `stopFind` — только в консоль: вкладка могла закрыться между нажатием и ответом,
 * тост об этом был бы шумом.
 */

import { useRef, useState } from 'react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { BrowserFindBar } from './BrowserChromeParts.js';

export interface FindBarProps {
  bridge: ParleyBridge;
  webContentsId: number;
  onClose(): void;
}

/** Запрос до 1000 символов (план, «Числа»). */
export function FindBar({ bridge, webContentsId, onClose }: FindBarProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<{ matches: number; active: number } | null>(null);
  // Ответы приходят асинхронно и могут обогнать друг друга: счётчик — только у последнего запроса.
  const seqRef = useRef(0);

  const find = (text: string, forward: boolean): void => {
    seqRef.current += 1;
    const seq = seqRef.current;
    if (text === '') {
      setResult(null);
      bridge.browser.stopFind(webContentsId).catch((error: unknown) => console.warn('[parley] browser stopFind', error));
      return;
    }
    bridge.browser
      .find(webContentsId, text, forward)
      .then((next) => {
        if (seq === seqRef.current) setResult(next);
      })
      .catch((error: unknown) => console.warn('[parley] browser find', error));
  };

  const close = (): void => {
    seqRef.current += 1;
    bridge.browser.stopFind(webContentsId).catch((error: unknown) => console.warn('[parley] browser stopFind', error));
    onClose();
  };

  const step = (forward: boolean): void => {
    if (query !== '') find(query, forward);
  };

  return <BrowserFindBar query={query} result={result}
    onChange={value => { setQuery(value); find(value, true); }} onStep={step} onClose={close}
    labels={{ find: S.actions.findInPage, placeholder: S.terminal.findPlaceholder, previous: S.terminal.previousMatch, next: S.terminal.nextMatch, close: S.common.close }} />;
}
