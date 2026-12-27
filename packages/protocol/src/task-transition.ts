/**
 * Перевод задач проекта из файлов в базу и обратно (этап 5, 5.3з; диалог — 5.4б.3). Оба направления в два шага, и оба
 * начинает только человек: `tasks.transition.check` сверяет и не меняет ни карточек, ни файлов, `tasks.transition.run`
 * выполняет подтверждённую сверку. Работают только в окне с `flowTasksV1`; телефону закрыты вместе с остальными `tasks.*`.
 */
import { z } from 'zod';
import type { TaskTransferProblem, TaskTransferProblemCode } from '@parley/core';

const id = z.string().min(1).max(128);
const projectPath = z.string().min(1).max(4096);
const number = z.string().regex(/^b-\d{3,}$/).max(32);
const count = z.int().nonnegative();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const iso = z.string().max(64);

/** Где живут задачи проекта. */
export const taskStoreMode = z.enum(['files', 'db']);

/** Что неоднозначно или испорчено: устраняет человек, в файле или решением `decisions`. */
export const taskTransitionProblemCode = z.enum([
  /** Карточки в нескольких файлах: выбор — `backlog.file.set`. */
  'source-ambiguous',
  'source-missing', 'source-invalid',
  /** Файл правили мимо Parley. При возврате его замену разрешает `decisions.replace`: путь → `detail`. */
  'source-changed',
  'card-invalid', 'date-invalid', 'number-duplicate', 'number-overflow',
  /** На номер ссылаются, а карточки нет. Удаление подтверждает `decisions.removed`. */
  'card-missing',
  'operation-conflict',
  /** Работы, сессии или комнаты из `taken` нет; ссылка — в `detail`. */
  'owner-unknown',
  'card-busy', 'verification-failed',
  /** Только возврат: карточка в In progress или Review без исполнителя. Увести такие в Backlog — `decisions.ownerless`. */
  'column-without-owner',
  'card-unrepresentable',
]);
export const taskTransitionProblem = z.strictObject({
  code: taskTransitionProblemCode, number: z.string().max(32).optional(), path: z.string().max(4096).optional(),
  /** Название карточки, код ошибки чтения, владелец или SHA-256 файла — по смыслу кода. */
  detail: z.string().max(4096).optional(),
  /** Где лежит прежняя версия файла, замена которого оборвалась. */
  saved: z.string().max(4096).optional(),
});

/** Чем проект занят. Проходит само или после действий человека; пока список не пуст, можно только сверить ещё раз. */
export const taskTransitionBlockerCode = z.enum([
  'operations-active',
  /** Живой или запускаемый процесс сессии. Спящие и закрытые не мешают. */
  'session-live',
  /** Запуск ждёт места на машине. */
  'launch-queued',
  /** Живая запись диспетчера: очередь, запуск, захват. */
  'dispatch-active',
  /** Принятый план держит карточку: его надо закончить или отменить. */
  'plan-active',
  /** Завершённый план ещё не отметил карточку. */
  'plan-intent',
  'map-unreadable',
  /** Уже идёт другой перевод. */
  'transfer-running',
  'lock-busy',
]);
export const taskTransitionBlocker = z.strictObject({
  code: taskTransitionBlockerCode, projectPath,
  workId: id.optional(), sessionId: id.optional(), number: z.string().max(128).optional(), planId: id.optional(),
});

/** О чём человек должен знать до подтверждения. Переходу не мешает. */
export const taskTransitionNoticeCode = z.enum([
  /** Строка без номера получит его. */
  'number-assigned',
  /** Когда карточка сменила колонку, неизвестно: журнал этого не застал. */
  'time-unknown',
  /** Исполнитель закрыт: карточка остаётся в колонке, назначение снимается. */
  'owner-ended',
  /** Только возврат: полю `field` в файлах нет места, оно остаётся в базе и её копии. */
  'field-lost',
]);
export const taskTransitionNotice = z.strictObject({
  code: taskTransitionNoticeCode, field: z.string().max(64).optional(),
  /** Сколько карточек всего; `cards` — первые 200. */
  total: count, cards: z.array(z.strictObject({ number, title: z.string() })).max(200),
});

/** «Входящие»: пока они и проект в разных режимах, перенос карточки между ними закрыт. */
const inbox = z.strictObject({ projectPath, mode: taskStoreMode }).nullable();

export const taskTransitionCheck = z.strictObject({
  projectId: id, projectPath, to: taskStoreMode,
  /**
   * `ready` — можно подтвердить; `blocked` — сначала устранить `problems` и дождаться `blockers`; `current` — проект уже там;
   * `interrupted` — прежний перевод оборвался и ждёт человека (`problems`): тот же `run` с его `checkId` закончит или отменит его.
   */
  state: z.enum(['ready', 'blocked', 'current', 'interrupted']),
  /** Что подтверждает человек; есть у `ready` и `interrupted`. */
  checkId: id.nullable(),
  /** Карточки, которые перейдут; `null` — помеха не дала их посчитать. */
  cards: z.strictObject({ total: count, backlog: count, 'in-progress': count, review: count, done: count }).nullable(),
  /** Предложения агентов, которые ждут человека. */
  suggestions: count.nullable(),
  /** Файлы, которые изменит переход. */
  files: z.array(projectPath),
  /** Только возврат, у `ready`: куда `run` положит прежний текст этих файлов. Копии живут до следующего удачного возврата проекта. */
  copies: z.array(z.strictObject({ path: projectPath, saved: z.string().max(4096) })).optional(),
  notices: z.array(taskTransitionNotice), problems: z.array(taskTransitionProblem), blockers: z.array(taskTransitionBlocker),
  /** `null` — сверяются сами «Входящие». */
  inbox,
});

export const taskTransitionReceipt = z.strictObject({ id, projectId: id, to: taskStoreMode, at: iso, cards: count });
export const taskTransitionRunResult = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('done'), receipt: taskTransitionReceipt }),
  /** Ничего не переведено. `check` — свежая сверка: у `ready` другой `checkId`, её подтверждают заново. */
  z.strictObject({ state: z.literal('refused'), check: taskTransitionCheck }),
]);

/** Правка файла проекта, который уже в базе: её сделали мимо Parley или прежняя сборка. Сама ничего не меняет в задачах. */
export const taskExternalChange = z.strictObject({
  kind: z.enum([
    /** `board.json`: прежняя сборка сдала карточку. */
    'submitted',
    /** `board.json`: прежняя сборка вернула карточку из Review в работу. */
    'returned',
    /** Другая правка файла; `number` — какой карточки, если это видно. */
    'edited',
    /** Файл с отметкой о переводе заменён: прежние сборки снова могут писать в файлы. */
    'guard-lost',
  ]),
  path: projectPath, number: number.nullable(), title: z.string().nullable(),
  /** SHA-256 файла: по нему окно помнит, что человек это уже видел. */
  digest: sha256,
});
export const taskTransitionState = z.strictObject({
  projectId: id, projectPath, mode: taskStoreMode,
  /** Оборванный перевод, который хост не смог закончить сам: проект закрыт для записи и запусков, пока человек не разберёт `problems`. */
  interrupted: z.strictObject({ to: taskStoreMode, checkId: id, problems: z.array(taskTransitionProblem) }).nullable(),
  external: z.array(taskExternalChange), inbox,
  /** Человек уже возвращал задачи в файлы: сам проект в базу больше не переходит. */
  returned: z.boolean().optional(),
});

export const taskTransitionMethodSchemas = {
  /** Только чтение. Перечитать — по `tasks.changed` этого проекта: событие приходит и на смену режима, и на внешнюю правку. */
  'tasks.transition.get': z.strictObject({ projectPath }),
  'tasks.transition.check': z.strictObject({
    projectPath, to: taskStoreMode,
    /** Решения человека по `problems` прошлой сверки. */
    decisions: z.strictObject({
      removed: z.array(number).max(10_000).optional(), ownerless: z.literal('backlog').optional(), replace: z.record(projectPath, sha256).optional(),
    }).optional(),
  }),
  /** Повтор с тем же `checkId` возвращает ту же квитанцию. */
  'tasks.transition.run': z.strictObject({ projectId: id, checkId: id }),
};
export type TaskTransitionMethodName = keyof typeof taskTransitionMethodSchemas;
export type TaskTransitionMethodParams<M extends TaskTransitionMethodName> = z.infer<(typeof taskTransitionMethodSchemas)[M]>;
export type TaskTransitionCheck = z.infer<typeof taskTransitionCheck>;
export type TaskTransitionState = z.infer<typeof taskTransitionState>;
export type TaskExternalChange = z.infer<typeof taskExternalChange>;
export interface TaskTransitionMethodResults {
  'tasks.transition.get': TaskTransitionState;
  'tasks.transition.check': TaskTransitionCheck;
  'tasks.transition.run': z.infer<typeof taskTransitionRunResult>;
}

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
export const taskTransitionCodesMatchCore: Equal<z.infer<typeof taskTransitionProblemCode>, TaskTransferProblemCode> = true;
export const taskTransitionProblemMatchesCore = (problem: TaskTransferProblem): z.infer<typeof taskTransitionProblem> => problem;
