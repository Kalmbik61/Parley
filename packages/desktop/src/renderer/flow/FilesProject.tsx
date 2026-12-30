/**
 * Проект, чьи задачи ещё в файлах. Окно само переводит их в базу: при открытии вкладки, при возврате фокуса в окно и после
 * изменения работ, без таймера и без двух запусков сразу. Пока что-то мешает, называет причину и файл или сессию; кнопок нет.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { TaskTransitionCheck } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { useHostSupports } from '../lib/capabilities.js';

type Problem = TaskTransitionCheck['problems'][number];
type Blocker = TaskTransitionCheck['blockers'][number];

function problemLine(problem: Problem): string {
  const texts: Record<Problem['code'], string> = S.board.transition.problem;
  // `detail` у `source-changed` — SHA-256 файла: человеку он ни к чему.
  const about = [problem.number, problem.path, problem.code === 'source-changed' ? undefined : problem.detail].filter(Boolean).join(' · ');
  return about === '' ? texts[problem.code] : `${texts[problem.code]} ${about}`;
}

function blockerLine(blocker: Blocker): string {
  const T = S.board.transition;
  const texts: Record<Blocker['code'], string> = T.blocker;
  const who = [blocker.number, blocker.workId, blocker.sessionId, blocker.planId === undefined ? undefined : T.planId(blocker.planId), blocker.projectPath].filter(Boolean).join(' · ');
  return `${texts[blocker.code]} ${who}`;
}

/** Своя фраза на каждый код отказа; незнакомый код виден вместе с текстом хоста. */
function failureLine(error: unknown): string {
  const T = S.board.transition;
  const { message, data } = decodeIpcError(error);
  const code = typeof data?.['code'] === 'string' ? data['code'] : undefined;
  const texts: Record<string, string | undefined> = T.failure;
  return (code === undefined ? undefined : texts[code]) ?? `${T.failed} ${[code, message].filter(Boolean).join(': ')}`;
}

/** `null` — задачи уже в базе; иначе что мешает. */
async function move(bridge: ParleyBridge, projectPath: string): Promise<string[] | null> {
  const state = await bridge.call('tasks.transition.get', { projectPath });
  if (state.mode === 'db') return null;
  // Оборванный перенос заканчивает или отменяет только хост на старте.
  if (state.interrupted !== null) return [S.board.transition.interrupted[state.interrupted.to], ...state.interrupted.problems.map(problemLine)];
  let check = await bridge.call('tasks.transition.check', { projectPath, to: 'db' });
  if (check.state === 'ready' && check.checkId !== null) {
    const result = await bridge.call('tasks.transition.run', { projectId: check.projectId, checkId: check.checkId });
    if (result.state === 'done') return null;
    check = result.check;
  }
  return check.state === 'current' ? null : [...check.blockers.map(blockerLine), ...check.problems.map(problemLine)];
}

/** Идущие переносы по проектам: вкладку могли закрыть и открыть снова, а второй перенос начинать нельзя. */
const moving = new Map<string, Promise<string[] | null>>();
function moveOnce(bridge: ParleyBridge, projectPath: string): Promise<string[] | null> {
  let current = moving.get(projectPath);
  if (current === undefined) {
    current = move(bridge, projectPath).finally(() => moving.delete(projectPath));
    moving.set(projectPath, current);
  }
  return current;
}

export function FilesProject({ bridge, projectPath, header, visible, onMoved }: {
  bridge: ParleyBridge; projectPath: string;
  /** Выбор проекта: уйти в другой можно и пока этот не переехал. */
  header: ReactNode;
  visible: boolean; onMoved(): void;
}): JSX.Element {
  const T = S.board.transition;
  const supported = useHostSupports('tasks.transition.run');
  const [held, setHeld] = useState<string[] | null>(null);
  const moved = useRef(onMoved);
  moved.current = onMoved;
  useEffect(() => {
    if (!visible || !supported) return;
    let closed = false;
    let busy = false;
    /** Событие пришло посреди попытки: после отказа пробуем ещё раз. */
    let again = false;
    const attempt = async (): Promise<void> => {
      if (busy) { again = true; return; }
      busy = true;
      do {
        again = false;
        const next = await moveOnce(bridge, projectPath).catch((error: unknown) => [failureLine(error)]);
        if (closed) return;
        if (next === null) { moved.current(); return; }
        setHeld(next);
      } while (again);
      busy = false;
    };
    const retry = (): void => { void attempt(); };
    retry();
    window.addEventListener('focus', retry);
    const off = bridge.on('works.changed', retry);
    return () => { closed = true; window.removeEventListener('focus', retry); off(); };
  }, [bridge, projectPath, visible, supported]);

  return (
    <div className="@container flex h-full min-h-0 flex-col">
      <div className="flex min-w-0 items-center gap-2 px-(--space-3) pt-(--space-3)">{header}</div>
      <div role="status" data-files-project="" className="flex min-w-0 flex-col gap-1 overflow-y-auto p-(--space-4) text-sm text-muted-foreground [overflow-wrap:anywhere]">
        {!supported ? <p className="m-0">{S.board.unavailable}</p> : held === null ? <p className="m-0">{T.moving}</p> : (
          <>
            <p className="m-0 text-foreground">{T.held}</p>
            {held.map((line, index) => <p key={index} data-held="" className="m-0">{line}</p>)}
          </>
        )}
      </div>
    </div>
  );
}
