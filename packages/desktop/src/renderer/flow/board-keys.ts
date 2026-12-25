/**
 * Клавиши доски (6.6в): `N` — новая задача, `F` — фильтр, `1` и `2` — доска и таблица. По `event.code`, чтобы работали и в
 * русской раскладке. В поле, меню, списке, диалоге, терминале и на неактивной вкладке молчат. Enter открывает карточку сам:
 * её название — кнопка.
 */
import { useEffect, useRef } from 'react';
import { focusContext } from '../keys/focus-context.js';

export interface BoardKeys { newTask?: (() => void) | undefined; filter?: (() => void) | undefined; board: () => void; table: () => void }

export function useBoardKeys(active: boolean, keys: BoardKeys): void {
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      const focused = document.activeElement;
      if (focusContext(focused) !== 'other' || focused?.closest('select, [role="menu"], [role="listbox"]')) return;
      const run = ({ KeyN: latest.current.newTask, KeyF: latest.current.filter, Digit1: latest.current.board, Digit2: latest.current.table } as
        Partial<Record<string, (() => void) | undefined>>)[event.code];
      if (run === undefined) return;
      event.preventDefault();
      run();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);
}
