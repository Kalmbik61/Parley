/**
 * Рабочая база Parley: одна SQLite-база `<parleyHome>/parley.db` на все работы и проекты (спека хранилища 6.1).
 * Вместо `works-index.json` и `map.json` по каталогам работ — таблицы `works` (карта без списков) и `entries`
 * (элементы списков карты). Встроенный `node:sqlite`, без внешних зависимостей.
 *
 * Базой владеет хост: на один `parleyHome` хост один (спека хранилища 6.1), поэтому дескриптор здесь один на процесс.
 */

import { closeSync, mkdirSync, openSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { upgradeLettersSchema } from './letter-upgrade.js';
import { parleyHome } from './store.js';

/**
 * `node:sqlite` подключается через `require`, а не статическим `import`: Vite 5 (под vitest 2) не знает модули, у которых
 * есть только имя с префиксом `node:`, срезает префикс и ищет пакет `sqlite`. Так база грузится одинаково из
 * `dist` ядра, хоста, приложения и из любых тестов, и конфиги vitest других пакетов трогать не нужно.
 */
const { DatabaseSync: Database } = createRequire(import.meta.url)(
  'node:sqlite',
) as typeof import('node:sqlite');

export const WORK_DB_FILE = 'parley.db';
/** Сколько соединение ждёт чужую блокировку по умолчанию; запись на время транзакции ставит своё и возвращает это (спека хранилища 6.9). */
export const BUSY_TIMEOUT_MS = 5000;

/**
 * Основа схемы (спека хранилища 6.1). `works` — строка на работу: заголовок, статус и версия вынесены в колонки
 * для выборок, остальная карта лежит в `work_json`, а то, чего схема ещё не знает, — в `extra_json`.
 * `entries` — списки карты по одному элементу на строку; `ord` хранит порядок внутри `kind`.
 */
const SCHEMA_BASE = `
CREATE TABLE works (
  project_path TEXT NOT NULL, id TEXT NOT NULL,
  title TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  work_json TEXT NOT NULL, extra_json TEXT NOT NULL,
  PRIMARY KEY (project_path, id));
CREATE TABLE entries (
  project_path TEXT NOT NULL, work_id TEXT NOT NULL,
  kind TEXT NOT NULL, key TEXT NOT NULL, ord INTEGER NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY (project_path, work_id, kind, key),
  FOREIGN KEY (project_path, work_id) REFERENCES works(project_path, id) ON DELETE CASCADE);
CREATE INDEX entries_order ON entries(project_path, work_id, kind, ord);
`;

/**
 * Письма в своих таблицах (спека хранилища 6.2, план 4). `messages` — строка на письмо: `seq` — число из `m-NN`, `id` —
 * номер как записан (`m-01`, `m-3795`), `recipients` — JSON `to`, `body` — JSON `{text, replyTo?, via?}`. `message_reads` —
 * кто и когда прочитал (прежний `readBy`). `message_unread` — кандидаты в непрочитанное: надмножество, окончательно письмо
 * отбирают живые правила (`recipientsOf`, `cancelledPlanLetter`, `isHumanUnread`) на маленьком наборе кандидатов.
 * Индекс `message_unread_seq` — для внешнего ключа на `messages(…, seq)`: первичный ключ кандидатов начинается с читателя, и
 * без индекса каскад каждого удалённого письма обходил бы всех кандидатов работы (замер: удаление комнаты из 20 000
 * писем при 32 000 кандидатов — 48 с без индекса, 0,6 с с ним). Индекс `messages_sender` — для писем одного отправителя в канале
 * по номеру (ответ человека на решение комнаты, `lastHumanDecision`): без него страница таких писем обходила канал целиком
 * (замер: 84 из 91 мс сборки снимка без писем при 100 000 письмах, спека rooms.mail 6.8).
 */
const SCHEMA_LETTERS = `
CREATE TABLE messages (
  project_path TEXT NOT NULL, work_id TEXT NOT NULL,
  seq INTEGER NOT NULL, id TEXT NOT NULL,
  room_id TEXT, sender TEXT NOT NULL, recipients TEXT NOT NULL,
  at TEXT NOT NULL, kind TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  body TEXT NOT NULL,
  PRIMARY KEY (project_path, work_id, seq),
  FOREIGN KEY (project_path, work_id) REFERENCES works(project_path, id) ON DELETE CASCADE);
CREATE UNIQUE INDEX messages_id ON messages(project_path, work_id, id);
CREATE INDEX messages_channel ON messages(project_path, work_id, room_id, seq);
CREATE INDEX messages_at ON messages(project_path, work_id, at);
CREATE INDEX messages_sender ON messages(project_path, work_id, room_id, sender, seq);
CREATE TABLE message_reads (
  project_path TEXT NOT NULL, work_id TEXT NOT NULL, seq INTEGER NOT NULL,
  reader TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (project_path, work_id, seq, reader),
  FOREIGN KEY (project_path, work_id, seq) REFERENCES messages(project_path, work_id, seq) ON DELETE CASCADE);
CREATE TABLE message_unread (
  project_path TEXT NOT NULL, work_id TEXT NOT NULL, reader TEXT NOT NULL,
  seq INTEGER NOT NULL, room_id TEXT,
  PRIMARY KEY (project_path, work_id, reader, seq),
  FOREIGN KEY (project_path, work_id, seq) REFERENCES messages(project_path, work_id, seq) ON DELETE CASCADE);
CREATE INDEX message_unread_seq ON message_unread(project_path, work_id, seq);
`;

/**
 * Индекс отправителя для баз версии 2, открытых до него: схема 2 не выпущена (живут только дома разработки), поэтому версию
 * не поднимаем, а при открытии дописываем индекс. `IF NOT EXISTS` — у новой базы и у той, что уже получила его, ничего не делает.
 */
const MESSAGES_SENDER_INDEX = 'CREATE INDEX IF NOT EXISTS messages_sender ON messages(project_path, work_id, room_id, sender, seq)';

/** Номер создания не зависит от часов/rowid и не освобождается при удалении работы. */
function upgradeIncarnations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE work_incarnation_clock (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      value INTEGER NOT NULL CHECK(typeof(value) = 'integer' AND value BETWEEN 0 AND 9007199254740991));
    INSERT INTO work_incarnation_clock VALUES (1, 0);
    ALTER TABLE works ADD COLUMN incarnation INTEGER NOT NULL DEFAULT 0;
  `);
  const assign = db.prepare('UPDATE works SET incarnation = ? WHERE rowid = ?');
  let next = 0;
  for (const row of db.prepare('SELECT rowid FROM works ORDER BY rowid').all()) {
    if (!Number.isSafeInteger(++next)) throw new Error('Work incarnation allocator exhausted');
    assign.run(next, row['rowid']!);
  }
  db.prepare('UPDATE work_incarnation_clock SET value = ? WHERE singleton = 1').run(next);
  db.exec(`
    CREATE TRIGGER works_assign_incarnation AFTER INSERT ON works BEGIN
      SELECT CASE WHEN (SELECT value FROM work_incarnation_clock WHERE singleton = 1) >= 9007199254740991
        THEN RAISE(ABORT, 'Work incarnation allocator exhausted') END;
      UPDATE work_incarnation_clock SET value = value + 1 WHERE singleton = 1;
      UPDATE works SET incarnation = (SELECT value FROM work_incarnation_clock WHERE singleton = 1)
        WHERE project_path = NEW.project_path AND id = NEW.id;
    END;
  `);
}

/**
 * Assistant Core: `assistant_jobs` — задания помощника (`idempotency_key` не даёт выполнить одно дело дважды),
 * `assistant_cards` — карточки подтверждения, что переживают рестарт хоста. `payload_json` карточки — всё, что хост
 * знает о действии помимо вида для окна (`view_json`). `IF NOT EXISTS`: шаг повторяем на базе, у которой версию опустили.
 */
const SCHEMA_ASSISTANT_CORE = `
  CREATE TABLE IF NOT EXISTS assistant_jobs (
    job_id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    origin TEXT NOT NULL,
    correlation_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','running','needs_confirmation','completed','failed','cancelled')),
    revision INTEGER NOT NULL,
    request_text TEXT NOT NULL,
    result_summary TEXT,
    provider TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_via TEXT,
    outcome TEXT);
  CREATE INDEX IF NOT EXISTS assistant_jobs_state ON assistant_jobs(state, provider, created_at);
  CREATE TABLE IF NOT EXISTS assistant_cards (
    proposal_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    view_json TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    source TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('active','decided','expired','superseded')),
    revision INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_via TEXT,
    outcome TEXT);
  CREATE INDEX IF NOT EXISTS assistant_cards_state ON assistant_cards(state, source, created_at);
`;

/**
 * Уведомления (спека 2026-11-03, T1): `notifications` — каноническое хранилище событий, только конверт (виды, счётчики,
 * маршруты, opaque-id; пользовательских текстов в строках нет). `UNIQUE(dedupe_key)` + `ON CONFLICT DO NOTHING` не дают
 * повтору события (reconnect, рестарт) создать вторую запись. `notification_outbox` — durable очередь доставки по каналам:
 * попытки, `next_attempt_at` и предел попыток. Пассивный сток: прошлые события при первом старте не заливаются.
 */
const SCHEMA_NOTIFICATIONS = `
  CREATE TABLE IF NOT EXISTS notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe_key TEXT NOT NULL UNIQUE,
    event_id TEXT NOT NULL,
    host_id TEXT NOT NULL,
    workspace_id TEXT,
    entity_ref TEXT NOT NULL,
    type TEXT NOT NULL,
    severity TEXT NOT NULL CHECK(severity IN ('info','warning','critical')),
    created_at INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    requires_action INTEGER NOT NULL CHECK(requires_action IN (0,1)),
    payload_ref TEXT,
    notification_id TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK(state IN ('new','seen','acked','expired')),
    seen_at INTEGER,
    acked_at INTEGER,
    acked_via TEXT);
  CREATE INDEX IF NOT EXISTS notifications_state ON notifications(state, created_at);
  CREATE TABLE IF NOT EXISTS notification_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    notification_id TEXT NOT NULL REFERENCES notifications(notification_id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    sent_at INTEGER,
    UNIQUE(notification_id, channel));
  CREATE INDEX IF NOT EXISTS notification_outbox_due ON notification_outbox(state, next_attempt_at);
`;

/**
 * Учёт голосовых сессий GPT-Live (спека 2026-11-03, B2): строка на сессию. `seconds_estimate` растёт по usage-событиям,
 * `seconds_final` и `cost_final` ставит `session.closed`; `state = 'closed'` — терминал. `cost_final` пока NULL:
 * тариф за секунду не зашит в код. День — локальный (`YYYY-MM-DD`), по нему B4 считает дневной лимит.
 */
const SCHEMA_VOICE_USAGE = `
  CREATE TABLE IF NOT EXISTS voice_usage (
    voice_session_id TEXT PRIMARY KEY,
    day TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','closed')),
    seconds_estimate INTEGER NOT NULL DEFAULT 0,
    seconds_final INTEGER,
    cost_final REAL,
    close_reason TEXT);
  CREATE INDEX IF NOT EXISTS voice_usage_day ON voice_usage(day);
`;

/**
 * Локальная телеметрия голоса (спека 2026-11-04 «Голос↔Ассистент», §11, T6): одна строка на сессию (`request_id = ''`) и
 * по строке на Request. Только числа, перечисления и id: ни аудио, ни транскрипта, ни текста итога. Строки сливаются по
 * ключу «сессия + Request» (новый факт дописывается, прежний не затирается). Таблица ограничена хостом (последние строки).
 */
const SCHEMA_VOICE_TELEMETRY = `
  CREATE TABLE IF NOT EXISTS voice_telemetry (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    voice_session_id TEXT NOT NULL,
    request_id TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL,
    first_audio_ms INTEGER,
    ack_audible TEXT CHECK(ack_audible IN ('true','false','unknown')),
    delegation_to_submit_ms INTEGER,
    transcript_wait_ms INTEGER,
    link_request_ms INTEGER,
    job_duration_ms INTEGER,
    result_hold_ms INTEGER,
    speech_state TEXT CHECK(speech_state IN ('queued','submitted','played','unknown','dropped')),
    interrupts INTEGER,
    superseded_count INTEGER,
    voice_seconds INTEGER,
    voice_cost_estimate_usd REAL,
    UNIQUE(voice_session_id, request_id));
`;

/**
 * Долговечные разговоры помощника (спека 2026-11-03, C1): история ходов острова и Telegram. Канал — атрибут сообщения,
 * а не разговора: оба канала пишут в один. `turn_key` + `role` уникальны в разговоре: повтор записи не плодит строк.
 * Тексты людей живут только здесь.
 */
const SCHEMA_ASSISTANT_CONVERSATIONS = `
  CREATE TABLE IF NOT EXISTS assistant_conversations (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS assistant_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
    turn_key TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user','assistant')),
    channel TEXT NOT NULL CHECK(channel IN ('island','telegram','reminder','voice')),
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(conversation_id, turn_key, role));
`;

/**
 * Request голосовых поручений (спека 2026-11-04 «Голос↔Ассистент», §4, T2): строка на поручение. `origin_key` уникален
 * (из исходных voiceSessionId + delegationId, после восстановления не меняется), `job_id` уникален: на Request ровно один
 * job. `seq` растёт в разговоре, `version` — своя, не ревизия job. `assistant_request_deliveries` — устойчивые отметки
 * доставки итога потребителю: `job_revision` — ревизия финального состояния job, которую он получил.
 */
const SCHEMA_ASSISTANT_REQUESTS = `
  CREATE TABLE IF NOT EXISTS assistant_requests (
    request_id TEXT PRIMARY KEY,
    origin_key TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    version INTEGER NOT NULL,
    text TEXT NOT NULL,
    context_json TEXT,
    job_id TEXT NOT NULL UNIQUE,
    superseded_by TEXT,
    transcript_partial INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(conversation_id, seq));
  CREATE TABLE IF NOT EXISTS assistant_request_deliveries (
    request_id TEXT NOT NULL REFERENCES assistant_requests(request_id) ON DELETE CASCADE,
    consumer TEXT NOT NULL,
    job_revision INTEGER NOT NULL,
    delivered_at INTEGER NOT NULL,
    PRIMARY KEY (request_id, consumer));
`;

/** Запуски агентов Parley и их расписания (спека агентов, задача 3.1): состояния и триггеры — перечисления в коде хоста, не CHECK. */
const SCHEMA_AGENT_RUNS = `
CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY, schedule_id TEXT, agent TEXT NOT NULL, agent_hash TEXT NOT NULL,
  project_path TEXT NOT NULL, task TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
  trigger TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT, summary TEXT NOT NULL DEFAULT '', tool_calls INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  provider_session_id TEXT, pid INTEGER, max_minutes INTEGER NOT NULL,
  created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT
);
CREATE INDEX IF NOT EXISTS agent_runs_schedule ON agent_runs (schedule_id, created_at);
CREATE TABLE IF NOT EXISTS agent_schedules (
  id TEXT PRIMARY KEY, agent TEXT NOT NULL, agent_hash TEXT NOT NULL, project_path TEXT NOT NULL,
  task TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
  every_minutes INTEGER NOT NULL, max_minutes INTEGER NOT NULL,
  state TEXT NOT NULL,
  pause_reason TEXT, next_due_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  failures INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
`;

/** Шаги запуска агента. Экспортируется: хранилище шагов выполняет её же при открытии (страховка от пропущенного шага). */
export const SCHEMA_AGENT_RUN_STEPS = `
CREATE TABLE IF NOT EXISTS agent_run_steps (
  run_id TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('tool', 'note')),
  tool TEXT,
  ok INTEGER,
  input TEXT,
  output TEXT,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER,
  PRIMARY KEY (run_id, seq)
);`;

/** Столбцы расписаний, которых нет в `SCHEMA_AGENT_RUNS`: правила времени и колонок. */
const AGENT_SCHEDULE_COLUMNS = [
  ['when_json', 'TEXT'],
  ['name', 'TEXT'],
  ['kind', "TEXT NOT NULL DEFAULT 'timer' CHECK (kind IN ('timer', 'column'))"],
  ['column_key', 'TEXT'],
  ['work_id', 'TEXT'],
  ['expires_days', 'INTEGER NOT NULL DEFAULT 7 CHECK (expires_days IN (7, 30))'],
  ['start_without_me', 'INTEGER NOT NULL DEFAULT 0 CHECK (start_without_me IN (0, 1))'],
] as const;

function ensureAgentScheduleColumns(db: DatabaseSync, columns: ReadonlyArray<readonly [string, string]>): void {
  db.exec(SCHEMA_AGENT_RUNS);
  const have = new Set(db.prepare('PRAGMA table_info(agent_schedules)').all().map((column) => column['name']));
  for (const [name, type] of columns) if (!have.has(name)) db.exec(`ALTER TABLE agent_schedules ADD COLUMN ${name} ${type}`);
}

/** Таблица расписаний со всеми столбцами, повторяемо: её зовут шаг 24 и открытие хранилища расписаний. */
export function ensureAgentScheduleSchema(db: DatabaseSync): void {
  ensureAgentScheduleColumns(db, [...AGENT_SCHEDULE_COLUMNS, ['session_access', 'TEXT']]);
}

/** Записи диспетчера доски (план доски, задача 1.2): состояния — перечисления в коде хоста, не CHECK. Экспортируется: хранилище выполняет её же при открытии (страховка от пропущенного шага). */
export const SCHEMA_BOARD_DISPATCH = `
CREATE TABLE IF NOT EXISTS board_dispatch (
  id TEXT PRIMARY KEY, card_project_path TEXT NOT NULL, work_project_path TEXT NOT NULL, card_id TEXT NOT NULL,
  work_id TEXT NOT NULL, trigger TEXT NOT NULL, target_json TEXT NOT NULL, provider TEXT NOT NULL, model TEXT,
  worktree INTEGER NOT NULL, prompt TEXT NOT NULL DEFAULT '', state TEXT NOT NULL, reason TEXT, detail TEXT NOT NULL DEFAULT '',
  start_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, retries INTEGER NOT NULL DEFAULT 0, label TEXT, run_ref TEXT,
  return_to_json TEXT, return_tries INTEGER NOT NULL DEFAULT 0, seen_result TEXT, seen_summary_hash TEXT,
  last_seen_at TEXT, ack_at TEXT, done_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS board_dispatch_card ON board_dispatch (card_project_path, card_id, created_at);
CREATE INDEX IF NOT EXISTS board_dispatch_state ON board_dispatch (state, start_at);
CREATE TABLE IF NOT EXISTS board_dispatch_starts (row_id TEXT NOT NULL, work_id TEXT NOT NULL, attempt INTEGER NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS board_dispatch_starts_work ON board_dispatch_starts (work_id, at);
CREATE TABLE IF NOT EXISTS board_dispatch_clock (id INTEGER PRIMARY KEY CHECK (id = 1), ticked_at TEXT NOT NULL);`;

/** Столбцы записи диспетчера, которых нет в `SCHEMA_BOARD_DISPATCH`: связь с расписанием (7.1), копия агента `own` (11.4), причина для перевода (12.10), резерв задачи (этап 5, 5.3г.2). */
const BOARD_DISPATCH_COLUMNS = [
  ['schedule_id', 'TEXT'],
  ['copy_path', 'TEXT'],
  ['copy_base', 'TEXT'],
  ['capture_at', 'TEXT'],
  ['branch', 'TEXT'],
  ['files_changed', 'INTEGER'],
  ['detail_text', 'TEXT'],
  ['task_run_id', 'TEXT'],
  // Начало ожидания человека: пишется один раз при остановке, по нему «Ждёт вас» отличает новую остановку от отложенной.
  ['waiting_since', 'TEXT'],
] as const;

/** Таблицы диспетчера со всеми столбцами, повторяемо: их зовут шаг 23 и открытие хранилища записей диспетчера. */
export function ensureBoardDispatchSchema(db: DatabaseSync): void {
  db.exec(SCHEMA_BOARD_DISPATCH);
  const have = new Set(db.prepare('PRAGMA table_info(board_dispatch)').all().map((column) => column['name']));
  for (const [name, type] of BOARD_DISPATCH_COLUMNS) if (!have.has(name)) db.exec(`ALTER TABLE board_dispatch ADD COLUMN ${name} ${type}`);
}

/** Шаг миграции: `up` выполняется внутри транзакции раннера, `user_version` ставит раннер. */
export interface MigrationStep {
  version: number;
  up(db: DatabaseSync): void;
}

/**
 * Реестр миграций: упорядоченный по возрастанию `version` список. Шаги 1–3 — записанная история схемы, не правится;
 * новая схема — новый шаг в конец с номером на единицу больше (номера не резервируются, версию схемы задаёт последний шаг).
 * Каждая закоммиченная промежуточная версия должна быть годной точкой старта для следующих шагов: шаг 2, например,
 * опирается на то, что его путь для базы версии 1 переносит и пустую базу.
 */
/** Итоги Decisions эмоции по сессии (V2): счётчики, входные токены и флаг запасного варианта. Только числа. */
const VOICE_TELEMETRY_DECISIONS_COLUMNS = [
  ['decisions_received', 'INTEGER'],
  ['decisions_rejected', 'INTEGER'],
  ['decisions_input_tokens', 'INTEGER'],
  ['decisions_fallback', 'INTEGER'],
] as const;

/** Доступ к сессии по ссылке. Живая ссылка у сессии одна; `$.shared` в карте — только признак для окна и сна. */
const SCHEMA_SESSION_LINKS = `
CREATE TABLE IF NOT EXISTS session_links (
  link_id TEXT PRIMARY KEY, route_id TEXT NOT NULL UNIQUE,
  project_path TEXT NOT NULL, work_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'session' CHECK(kind = 'session'), session_id TEXT NOT NULL,
  rights TEXT NOT NULL CHECK(rights IN ('write','view')), max_people INTEGER NOT NULL CHECK(max_people >= 1),
  expires_at INTEGER NOT NULL, visible_from TEXT, browser TEXT, web_origin TEXT NOT NULL, access_epoch TEXT NOT NULL,
  address_hash TEXT, state TEXT NOT NULL CHECK(state IN ('on','off')),
  FOREIGN KEY(project_path, work_id, kind, session_id) REFERENCES entries(project_path, work_id, kind, key) ON DELETE CASCADE);
CREATE UNIQUE INDEX IF NOT EXISTS session_links_one ON session_links(project_path, work_id, session_id) WHERE state = 'on';
CREATE TABLE IF NOT EXISTS session_link_people (
  person_id TEXT PRIMARY KEY, link_id TEXT NOT NULL REFERENCES session_links(link_id) ON DELETE CASCADE,
  guest_key TEXT NOT NULL, name TEXT NOT NULL, rights TEXT NOT NULL CHECK(rights IN ('write','view')),
  state TEXT NOT NULL CHECK(state IN ('in','removed')), joined_at INTEGER NOT NULL, UNIQUE(link_id, guest_key));
CREATE TABLE IF NOT EXISTS session_link_messages (
  id TEXT PRIMARY KEY, link_id TEXT NOT NULL REFERENCES session_links(link_id) ON DELETE CASCADE,
  person_id TEXT NOT NULL REFERENCES session_link_people(person_id) ON DELETE CASCADE,
  client_msg_id TEXT NOT NULL, text TEXT NOT NULL, attachment_ids TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','sending','sent','refused','cancelled','unknown')), at INTEGER NOT NULL,
  UNIQUE(person_id, client_msg_id));
CREATE INDEX IF NOT EXISTS session_link_messages_link ON session_link_messages(link_id, state);
CREATE TRIGGER IF NOT EXISTS session_link_on AFTER INSERT ON session_links WHEN NEW.state = 'on' BEGIN
  UPDATE entries SET json = json_set(json, '$.shared', json('true'))
    WHERE project_path = NEW.project_path AND work_id = NEW.work_id AND kind = 'session' AND key = NEW.session_id;
  UPDATE works SET version = version + 1 WHERE project_path = NEW.project_path AND id = NEW.work_id;
END;
CREATE TRIGGER IF NOT EXISTS session_link_off AFTER UPDATE OF state ON session_links WHEN OLD.state = 'on' AND NEW.state = 'off' BEGIN
  UPDATE entries SET json = json_remove(json, '$.shared')
    WHERE project_path = NEW.project_path AND work_id = NEW.work_id AND kind = 'session' AND key = NEW.session_id;
  UPDATE works SET version = version + 1 WHERE project_path = NEW.project_path AND id = NEW.work_id;
END;
`;

/**
 * Общий браузер по ссылке: `$.sharedBrowser` — id живой ссылки, у которой он включён. Id, а не «да»: замена ссылки даёт
 * другой профиль панели. Живым ссылкам с браузером, созданным до шага, признак ставится здесь же.
 */
const SCHEMA_SESSION_LINK_BROWSER = `
CREATE TRIGGER IF NOT EXISTS session_link_browser_on AFTER INSERT ON session_links WHEN NEW.state = 'on' AND NEW.browser IS NOT NULL BEGIN
  UPDATE entries SET json = json_set(json, '$.sharedBrowser', NEW.link_id)
    WHERE project_path = NEW.project_path AND work_id = NEW.work_id AND kind = 'session' AND key = NEW.session_id;
  UPDATE works SET version = version + 1 WHERE project_path = NEW.project_path AND id = NEW.work_id;
END;
CREATE TRIGGER IF NOT EXISTS session_link_browser_change AFTER UPDATE OF browser ON session_links
  WHEN NEW.state = 'on' AND (OLD.browser IS NULL) <> (NEW.browser IS NULL) BEGIN
  UPDATE entries SET json = CASE WHEN NEW.browser IS NULL THEN json_remove(json, '$.sharedBrowser') ELSE json_set(json, '$.sharedBrowser', NEW.link_id) END
    WHERE project_path = NEW.project_path AND work_id = NEW.work_id AND kind = 'session' AND key = NEW.session_id;
  UPDATE works SET version = version + 1 WHERE project_path = NEW.project_path AND id = NEW.work_id;
END;
CREATE TRIGGER IF NOT EXISTS session_link_browser_off AFTER UPDATE OF state ON session_links
  WHEN OLD.state = 'on' AND NEW.state = 'off' AND OLD.browser IS NOT NULL BEGIN
  UPDATE entries SET json = json_remove(json, '$.sharedBrowser')
    WHERE project_path = NEW.project_path AND work_id = NEW.work_id AND kind = 'session' AND key = NEW.session_id;
  UPDATE works SET version = version + 1 WHERE project_path = NEW.project_path AND id = NEW.work_id;
END;
UPDATE entries SET json = json_set(entries.json, '$.sharedBrowser', l.link_id) FROM session_links l
  WHERE l.state = 'on' AND l.browser IS NOT NULL
    AND entries.project_path = l.project_path AND entries.work_id = l.work_id AND entries.kind = 'session' AND entries.key = l.session_id;
UPDATE works SET version = version + 1 WHERE EXISTS (SELECT 1 FROM session_links l
  WHERE l.state = 'on' AND l.browser IS NOT NULL AND l.project_path = works.project_path AND l.work_id = works.id);
`;

const SCHEMA_GUEST = `
CREATE TABLE IF NOT EXISTS guest_sessions (
  instance_id TEXT PRIMARY KEY,
  project_path TEXT NOT NULL, work_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'session' CHECK(kind = 'session'),
  session_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'prepared' CHECK(state IN ('prepared','issued','pending','shared','revoked','closed')),
  next_seq INTEGER NOT NULL DEFAULT 1, shared_seq INTEGER, closed_seq INTEGER,
  result_json TEXT NOT NULL DEFAULT '{"state":"none"}',
  UNIQUE(project_path, work_id, session_id),
  FOREIGN KEY(project_path, work_id, kind, session_id) REFERENCES entries(project_path, work_id, kind, key) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS guest_admissions (
  admission_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES guest_sessions(instance_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL, route_id TEXT NOT NULL UNIQUE, guest_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL, web_origin TEXT NOT NULL, access_epoch TEXT NOT NULL DEFAULT '', guest_key TEXT,
  state TEXT NOT NULL CHECK(state IN ('issued','replaced','bound','revoked')),
  UNIQUE(instance_id, generation));
CREATE TABLE IF NOT EXISTS guest_messages (
  instance_id TEXT NOT NULL REFERENCES guest_sessions(instance_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, sender TEXT NOT NULL, client_msg_id TEXT NOT NULL,
  author_json TEXT NOT NULL, text TEXT NOT NULL, attachment_ids TEXT NOT NULL, reply_to TEXT,
  queue_state TEXT NOT NULL CHECK(queue_state IN ('none','queued','running','done','cancelled','interrupted')),
  PRIMARY KEY(instance_id, seq), UNIQUE(instance_id, sender, client_msg_id));
CREATE TABLE IF NOT EXISTS guest_attachments (
  instance_id TEXT NOT NULL REFERENCES guest_sessions(instance_id) ON DELETE CASCADE,
  id TEXT NOT NULL, sender TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL CHECK(size >= 0),
  storage_key TEXT NOT NULL, PRIMARY KEY(instance_id, id));
CREATE TRIGGER IF NOT EXISTS guest_map_insert AFTER INSERT ON guest_sessions BEGIN
  UPDATE entries SET json = json_set(json, '$.guest', json_object('state', NEW.state))
    WHERE project_path = NEW.project_path AND work_id = NEW.work_id AND kind = 'session' AND key = NEW.session_id;
  UPDATE works SET version = version + 1 WHERE project_path = NEW.project_path AND id = NEW.work_id;
END;
CREATE TRIGGER IF NOT EXISTS guest_map_state AFTER UPDATE OF state ON guest_sessions BEGIN
  UPDATE entries SET json = json_set(json, '$.guest', json_object('state', NEW.state))
    WHERE project_path = NEW.project_path AND work_id = NEW.work_id AND kind = 'session' AND key = NEW.session_id;
  UPDATE works SET version = version + 1 WHERE project_path = NEW.project_path AND id = NEW.work_id;
END;
`;

/**
 * Общий проект задач, номера и журнал (спецификация 2026-12-25, §2). `path` — общая папка проекта (`sharedProjectPaths`),
 * `journal_seq` — последний выданный номер события в проекте. `task_numbers` связывает номер `b-NNN` с постоянным ID
 * задачи. `task_events` только пополняется: порядок задаёт `seq`, ключ повтора — команда и номер события внутри неё. `session` —
 * сессия отрезка или назначения: по ней старт и выход процесса находят свои задачи, не читая весь журнал.
 */
const SCHEMA_TASK_EVENTS = `
CREATE TABLE IF NOT EXISTS task_projects (
  id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, journal_seq INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS task_numbers (
  project_id TEXT NOT NULL REFERENCES task_projects(id), number TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY (project_id, number), UNIQUE (project_id, task_id));
CREATE TABLE IF NOT EXISTS task_events (
  project_id TEXT NOT NULL REFERENCES task_projects(id), seq INTEGER NOT NULL,
  command_id TEXT NOT NULL, command_index INTEGER NOT NULL,
  at TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL,
  task_id TEXT, from_column TEXT, to_column TEXT, cycle_id TEXT, run_id TEXT, round INTEGER, attempt_id TEXT,
  data_json TEXT,
  session TEXT GENERATED ALWAYS AS (coalesce(json_extract(data_json, '$.session'), json_extract(data_json, '$.taken'))) VIRTUAL,
  PRIMARY KEY (project_id, seq),
  UNIQUE (project_id, command_id, command_index),
  FOREIGN KEY (project_id, task_id) REFERENCES task_numbers(project_id, task_id));
CREATE INDEX IF NOT EXISTS task_events_task ON task_events(project_id, task_id, seq);
CREATE INDEX IF NOT EXISTS task_events_session ON task_events(project_id, session, task_id) WHERE session IS NOT NULL;
`;

/**
 * Хранилище задач (спецификация 2026-12-25, §2). `mode` проекта — кто хранит карточки (`files` или `db`), `generation` —
 * поколение записи: растёт при переключении и лишает прежнего писателя права записи. `task_seq` и `suggestion_seq` —
 * последние выданные номера `b-NNN` и `sg-NN`. `task_project_paths` помнит, под какими папками проект открывали: общий
 * путь лежит в `task_projects.path`. Строка `task_numbers` переживает удаление задачи, `moved_to` ведёт на неё же в
 * другом проекте. Цели, циклы и назначения придут со своими таблицами.
 */
const TASK_STORE_COLUMNS = [
  ['task_projects', 'kind', "TEXT NOT NULL DEFAULT 'project'"],
  ['task_projects', 'mode', "TEXT NOT NULL DEFAULT 'files'"],
  ['task_projects', 'generation', 'INTEGER NOT NULL DEFAULT 0'],
  ['task_projects', 'task_seq', 'INTEGER NOT NULL DEFAULT 0'],
  ['task_projects', 'suggestion_seq', 'INTEGER NOT NULL DEFAULT 0'],
  ['task_numbers', 'moved_to', 'TEXT REFERENCES task_numbers(task_id)'],
] as const;

const SCHEMA_TASK_STORE = `
CREATE UNIQUE INDEX IF NOT EXISTS task_numbers_identity ON task_numbers (project_id, number, task_id);
CREATE TABLE IF NOT EXISTS task_project_paths (
  path TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_projects(id));
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number TEXT NOT NULL,
  title TEXT NOT NULL, description TEXT NOT NULL, section TEXT, author TEXT, work_id TEXT, due_date TEXT,
  priority TEXT NOT NULL, board_column TEXT NOT NULL, position INTEGER NOT NULL,
  goal_id TEXT, cycle_id TEXT, cycle_entered_at TEXT,
  criteria_version INTEGER NOT NULL, last_work_at TEXT, closed_at TEXT, closed_kind TEXT, archived_at TEXT,
  version INTEGER NOT NULL, created_at TEXT, updated_at TEXT NOT NULL,
  UNIQUE (project_id, number),
  FOREIGN KEY (project_id, number, id) REFERENCES task_numbers(project_id, number, task_id));
CREATE INDEX IF NOT EXISTS tasks_order ON tasks (project_id, board_column, position);
CREATE TABLE IF NOT EXISTS task_columns (
  project_id TEXT NOT NULL REFERENCES task_projects(id), board_column TEXT NOT NULL, order_version INTEGER NOT NULL,
  PRIMARY KEY (project_id, board_column));
CREATE TABLE IF NOT EXISTS task_suggestions (
  project_id TEXT NOT NULL REFERENCES task_projects(id), id TEXT NOT NULL, kind TEXT NOT NULL,
  title TEXT NOT NULL, details TEXT NOT NULL, why TEXT NOT NULL, work_id TEXT NOT NULL, session_id TEXT NOT NULL,
  created_at TEXT NOT NULL, status TEXT NOT NULL, task_id TEXT,
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (project_id, task_id) REFERENCES task_numbers(project_id, task_id));
CREATE TABLE IF NOT EXISTS task_commands (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_projects(id), caller TEXT NOT NULL,
  command_id TEXT NOT NULL, fingerprint TEXT NOT NULL, result_json TEXT NOT NULL, at TEXT NOT NULL,
  UNIQUE (project_id, caller, command_id));
CREATE TABLE IF NOT EXISTS task_outbox (
  project_id TEXT NOT NULL REFERENCES task_projects(id), effect_key TEXT NOT NULL,
  command_id TEXT NOT NULL REFERENCES task_commands(id) DEFERRABLE INITIALLY DEFERRED,
  target TEXT NOT NULL, payload_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, acked_at TEXT,
  PRIMARY KEY (project_id, effect_key));
`;

/** Сохранённые виды доски (доска, Х10); лимит колонки лежит рядом с версией её порядка. */
const TASK_VIEW_COLUMNS = [['task_columns', 'soft_limit', 'INTEGER']] as const;
const SCHEMA_TASK_VIEWS = `
CREATE TABLE IF NOT EXISTS task_views (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_projects(id), name TEXT NOT NULL, position INTEGER NOT NULL,
  settings_json TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS task_views_project ON task_views (project_id, position);
`;

/**
 * Цели и циклы (этап 8, задача 8.0а). У `tasks.goal_id` и `tasks.cycle_id` внешних ключей нет: составной ключ SQLite не
 * добавит без пересборки таблицы, поэтому цель и цикл проверяют команды. Снимки не ссылаются и на задачи: отчёт переживает
 * их удаление и перенос.
 */
const TASK_PLANNING_COLUMNS = [
  ['task_projects', 'time_zone', 'TEXT'],
  ['task_projects', 'stall_hours', 'INTEGER NOT NULL DEFAULT 72 CHECK (stall_hours BETWEEN 1 AND 720)'],
  ['document_links', 'goal_id', 'TEXT REFERENCES goals(id) ON DELETE CASCADE'],
] as const;
const SCHEMA_TASK_PLANNING = `
CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_projects(id), name TEXT NOT NULL, result TEXT NOT NULL,
  start_date TEXT NOT NULL, due_date TEXT NOT NULL, assessment TEXT, assessed_by TEXT, assessed_at TEXT,
  version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (project_id, id), CHECK (due_date > start_date));
CREATE TABLE IF NOT EXISTS cycles (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_projects(id), name TEXT NOT NULL, purpose TEXT NOT NULL,
  goal_id TEXT, start_date TEXT NOT NULL, end_date TEXT NOT NULL, state TEXT NOT NULL,
  started_at TEXT, finished_at TEXT, started_seq INTEGER, finished_seq INTEGER,
  version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (project_id, id), CHECK (end_date >= start_date),
  FOREIGN KEY (project_id, goal_id) REFERENCES goals(project_id, id));
CREATE UNIQUE INDEX IF NOT EXISTS cycles_active ON cycles (project_id) WHERE state = 'active';
CREATE TABLE IF NOT EXISTS cycle_snapshots (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, cycle_id TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, seq INTEGER NOT NULL,
  start_date TEXT NOT NULL, end_date TEXT NOT NULL, time_zone TEXT NOT NULL, calc_version INTEGER NOT NULL,
  totals_json TEXT NOT NULL, days_json TEXT NOT NULL,
  UNIQUE (cycle_id, kind), FOREIGN KEY (project_id, cycle_id) REFERENCES cycles(project_id, id));
CREATE TABLE IF NOT EXISTS cycle_snapshot_tasks (
  snapshot_id TEXT NOT NULL REFERENCES cycle_snapshots(id), project_id TEXT NOT NULL REFERENCES task_projects(id), task_id TEXT NOT NULL,
  number TEXT NOT NULL, title TEXT NOT NULL, board_column TEXT NOT NULL, closed_kind TEXT, entered_at TEXT, added INTEGER NOT NULL,
  outcome TEXT NOT NULL, target_cycle_id TEXT, left_at TEXT,
  PRIMARY KEY (snapshot_id, task_id));
CREATE INDEX IF NOT EXISTS tasks_goal ON tasks (goal_id) WHERE goal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_cycle ON tasks (cycle_id) WHERE cycle_id IS NOT NULL;
`;
const TASK_GOAL_DOCUMENTS = 'CREATE UNIQUE INDEX IF NOT EXISTS document_links_goal ON document_links (goal_id, kind, path) WHERE goal_id IS NOT NULL;';

/**
 * Пояс компьютера: сроки проекта считаются в нём и не сдвигаются, когда человек уезжает. При непонятном `TZ` среда пояса
 * не называет, хотя тип обещает строку.
 */
export const computerZone = (): string => (Intl.DateTimeFormat().resolvedOptions().timeZone as string | undefined) ?? 'UTC';

/**
 * Назначения задач (спецификация 2026-12-25, §4). Строка без `released_at` — единственный владелец карточки, в том числе
 * в очереди: второго не пускает частичный уникальный индекс. `generation` растёт с каждым назначением задачи и отличает
 * ответ прежнего исполнителя. `owner` — `w-NN/s-NN` или `w-NN/r-NN` в работе проекта `work_project_path`; пусто, пока
 * сессии ещё нет.
 */
const SCHEMA_TASK_RUNS = `
CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
  kind TEXT NOT NULL, initiator TEXT NOT NULL, work_project_path TEXT, owner TEXT,
  round INTEGER NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL,
  created_at TEXT NOT NULL, released_at TEXT,
  UNIQUE (task_id, generation),
  FOREIGN KEY (project_id, task_id) REFERENCES task_numbers(project_id, task_id));
CREATE UNIQUE INDEX IF NOT EXISTS task_runs_open ON task_runs (task_id) WHERE released_at IS NULL;
`;

/**
 * Метки, подзадачи, связи и документы карточки (спецификация 2026-12-25, §2.1; доска, Х6–Х9). Строки уходят вместе с
 * карточкой; перенос в другой проект переписывает их заранее. `goal_id` у документов добавит этап 8.
 */
const SCHEMA_TASK_EXTRAS = `
CREATE UNIQUE INDEX IF NOT EXISTS tasks_identity ON tasks (project_id, id);
CREATE TABLE IF NOT EXISTS labels (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_projects(id), name TEXT NOT NULL, name_key TEXT NOT NULL,
  color TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (project_id, name_key), UNIQUE (project_id, id));
CREATE TABLE IF NOT EXISTS task_labels (
  project_id TEXT NOT NULL, task_id TEXT NOT NULL, label_id TEXT NOT NULL,
  PRIMARY KEY (task_id, label_id),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, label_id) REFERENCES labels(project_id, id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS task_items (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, text TEXT NOT NULL, position INTEGER NOT NULL,
  done INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS task_items_task ON task_items (task_id, position);
CREATE TABLE IF NOT EXISTS task_links (
  project_id TEXT NOT NULL, from_task_id TEXT NOT NULL, to_task_id TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (from_task_id, to_task_id, kind), CHECK (from_task_id <> to_task_id),
  FOREIGN KEY (project_id, from_task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, to_task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS document_links (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT, position INTEGER NOT NULL, label TEXT, kind TEXT NOT NULL,
  path TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (task_id, kind, path),
  FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, id) ON DELETE CASCADE);
`;

/**
 * Переводы проекта между файлами и базой (спецификация 2026-12-25, §7; этап 5, задачи 5.3е.2 и 5.3ж). `kind` — `import` или
 * `export`, `generation` — поколение проекта, для которого перевод готовили. В `before_bytes` исходный файл байт в байт
 * (NULL — файла не было), в `after_bytes` — он же после перевода: у импорта файлы не меняются, и там текст с выданными
 * номерами, основа обратной выгрузки.
 */
const SCHEMA_TASK_TRANSFERS = `
CREATE TABLE IF NOT EXISTS task_transfers (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES task_projects(id), kind TEXT NOT NULL, state TEXT NOT NULL,
  generation INTEGER NOT NULL, digest TEXT NOT NULL, data_json TEXT NOT NULL, created_at TEXT NOT NULL, finished_at TEXT);
CREATE INDEX IF NOT EXISTS task_transfers_state ON task_transfers (project_id, kind, state);
CREATE TABLE IF NOT EXISTS task_transfer_files (
  transfer_id TEXT NOT NULL REFERENCES task_transfers(id) ON DELETE CASCADE, role TEXT NOT NULL, path TEXT NOT NULL,
  before_bytes BLOB, after_bytes BLOB,
  PRIMARY KEY (transfer_id, role));
`;

/**
 * Расход по агентам (этап 8, задача 8.4б): сессия с одним агентом за сутки проекта. Задачи в ключе нет — иначе сессия с двумя
 * задачами посчиталась бы дважды; `coverage` в него не входит, потому что у той же строки меняется. `input` — весь вход вместе
 * с кэшем, `null` — неизвестно.
 */
/**
 * Отсрочки «Ждёт вас» и позиция чтения «Изменилось» (этап 8, задача 8.1а). Сами причины не хранятся: их считают из задач.
 * `cause` — ключ причины; пустой — строка позиции чтения задачи.
 */
const SCHEMA_TASK_ATTENTION = `
CREATE TABLE IF NOT EXISTS task_attention (
  project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, cause TEXT NOT NULL,
  snoozed_until TEXT, read_seq INTEGER, PRIMARY KEY (task_id, cause));
CREATE INDEX IF NOT EXISTS task_attention_project ON task_attention (project_id);
`;
const SCHEMA_TASK_USAGE = `
CREATE TABLE IF NOT EXISTS task_usage (
  project_id TEXT NOT NULL REFERENCES task_projects(id), work_path TEXT NOT NULL, session TEXT NOT NULL, agent_key TEXT NOT NULL, day TEXT NOT NULL,
  task_id TEXT, attempt_id TEXT, from_at TEXT NOT NULL, to_at TEXT NOT NULL, input INTEGER, output INTEGER, coverage TEXT,
  completeness TEXT NOT NULL, stale INTEGER NOT NULL, observed_at TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, day, work_path, session, agent_key));
`;

/** Что агент сделал или предложил в Agents (`parley-agents/changes.ts`). `before_json` — запись до действия, без ключей. */
const SCHEMA_AGENT_CHANGES = `
CREATE TABLE IF NOT EXISTS agent_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  state TEXT NOT NULL CHECK (state IN ('running', 'unknown', 'proposed', 'applied', 'undone', 'dismissed')),
  action TEXT NOT NULL, object TEXT NOT NULL, object_id TEXT, method TEXT NOT NULL, params_json TEXT NOT NULL,
  before_json TEXT, after_seen TEXT, result_json TEXT, reason TEXT, why TEXT NOT NULL, request TEXT,
  project_path TEXT NOT NULL, work_id TEXT NOT NULL, session_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS agent_changes_state ON agent_changes (state);
`;

/**
 * Флоу: задача, которую ведёт команда (спецификация движка 2026-12-25, §2; задача 7.2а). Открытая строка `task_runs` с
 * `kind = 'flow'` держит карточку и без `owner`. `head_sha` — внутренняя голова, от неё создают копии этапов; `branch` и
 * `branch_sha` — ветка, выданная человеку. `queue_seq` — место среди флоу проекта. Прочим назначениям столбцы не нужны.
 * `receipt_json` в `task_outbox` — чем подтверждён шаг движка (PID, SHA, ref).
 */
const FLOW_COLUMNS = [
  ['task_runs', 'route', 'TEXT'],
  ['task_runs', 'wait_reason', 'TEXT'],
  ['task_runs', 'wait_json', 'TEXT'],
  ['task_runs', 'queue_seq', 'INTEGER'],
  ['task_runs', 'head_sha', 'TEXT'],
  ['task_runs', 'branch', 'TEXT'],
  ['task_runs', 'branch_sha', 'TEXT'],
  ['task_runs', 'stages_json', 'TEXT'],
  ['task_runs', 'previous_run_id', 'TEXT REFERENCES task_runs(id)'],
  ['task_outbox', 'receipt_json', 'TEXT'],
] as const;

/**
 * `task_attempts.ended_at` — попытка отдала место следующей. `unknown` его не отдаёт: пока исход не доказан, второго
 * старта быть не должно. `not-submitted` и `interrupted` держат место, пока их не продолжат или не начнут этап заново.
 * У разбора (`parse`) нет запуска: до Start карточка свободна. Действует разбор, чей ID стоит в `flow_proposals`.
 *
 * `code_sha` в `task_results` — проверенный код у проверяющих, снимок у разработки. `since_version` критерия — версия
 * условий задачи, с которой действует его текст: вердикты по прежнему тексту в счёт неудач не идут. Вердикт засчитан,
 * только если его `code_sha` и `criteria_version` совпали с текущими; повтор сдачи второго вердикта не создаёт.
 */
const SCHEMA_FLOW = `
CREATE UNIQUE INDEX IF NOT EXISTS task_runs_identity ON task_runs (project_id, task_id, id);
CREATE TABLE IF NOT EXISTS task_attempts (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT,
  round INTEGER NOT NULL, stage TEXT NOT NULL, part TEXT NOT NULL DEFAULT '', number INTEGER NOT NULL, parent_id TEXT,
  start_key TEXT NOT NULL UNIQUE, brief TEXT NOT NULL, input_json TEXT, criteria_version INTEGER NOT NULL,
  agent TEXT NOT NULL, agent_hash TEXT, provider TEXT NOT NULL, model TEXT, permission_mode TEXT NOT NULL,
  work_id TEXT, session_id TEXT, base_sha TEXT, copy_path TEXT, branch TEXT, conversation_id TEXT, turn_id TEXT,
  state TEXT NOT NULL, reason TEXT,
  created_at TEXT NOT NULL, queued_at TEXT, started_at TEXT, ended_at TEXT, updated_at TEXT NOT NULL,
  UNIQUE (project_id, task_id, id),
  CHECK ((stage = 'parse') = (run_id IS NULL)),
  CHECK (CASE WHEN state IN ('reserved', 'starting', 'running', 'submitted', 'unknown') THEN ended_at IS NULL
    WHEN state IN ('finished', 'cancelled', 'refused') THEN ended_at IS NOT NULL
    ELSE state IN ('not-submitted', 'interrupted') END),
  FOREIGN KEY (project_id, task_id) REFERENCES task_numbers(project_id, task_id),
  FOREIGN KEY (project_id, task_id, run_id) REFERENCES task_runs(project_id, task_id, id),
  FOREIGN KEY (project_id, task_id, parent_id) REFERENCES task_attempts(project_id, task_id, id));
CREATE UNIQUE INDEX IF NOT EXISTS task_attempts_active ON task_attempts (run_id) WHERE ended_at IS NULL AND run_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS task_attempts_parsing ON task_attempts (task_id) WHERE ended_at IS NULL AND run_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS task_attempts_key ON task_attempts (run_id, round, stage, part, number) WHERE run_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS task_attempts_parse_key ON task_attempts (task_id, number) WHERE run_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS task_attempts_session ON task_attempts (project_id, work_id, session_id) WHERE session_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS flow_proposals (
  task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, version INTEGER NOT NULL, attempt_id TEXT,
  state TEXT NOT NULL CHECK (state IN ('parsing', 'ready', 'failed', 'dismissed')), reason TEXT, action TEXT,
  content_json TEXT, work_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  CHECK (state <> 'parsing' OR attempt_id IS NOT NULL),
  FOREIGN KEY (project_id, task_id) REFERENCES task_numbers(project_id, task_id),
  FOREIGN KEY (project_id, task_id, attempt_id) REFERENCES task_attempts(project_id, task_id, id));
CREATE TABLE IF NOT EXISTS task_results (
  attempt_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
  text TEXT, artifacts_json TEXT NOT NULL, output_json TEXT, code_sha TEXT, source TEXT NOT NULL, submitted_at TEXT NOT NULL,
  UNIQUE (project_id, task_id, attempt_id),
  FOREIGN KEY (project_id, task_id, attempt_id) REFERENCES task_attempts(project_id, task_id, id));
CREATE TABLE IF NOT EXISTS task_criteria (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, position INTEGER NOT NULL,
  text TEXT NOT NULL, author TEXT NOT NULL, since_version INTEGER NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, removed_at TEXT,
  UNIQUE (project_id, task_id, id),
  FOREIGN KEY (project_id, task_id) REFERENCES task_numbers(project_id, task_id));
CREATE TABLE IF NOT EXISTS task_checks (
  attempt_id TEXT NOT NULL, criterion_id TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
  stage TEXT NOT NULL, code_sha TEXT NOT NULL, criteria_version INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'fail', 'not-checked')),
  expected TEXT, actual TEXT, reason TEXT, evidence_json TEXT, at TEXT NOT NULL,
  PRIMARY KEY (attempt_id, criterion_id),
  FOREIGN KEY (project_id, task_id, attempt_id) REFERENCES task_results(project_id, task_id, attempt_id),
  FOREIGN KEY (project_id, task_id, criterion_id) REFERENCES task_criteria(project_id, task_id, id));
CREATE INDEX IF NOT EXISTS task_checks_result ON task_checks (project_id, task_id, code_sha, criteria_version, stage, criterion_id);
CREATE TABLE IF NOT EXISTS task_questions (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT, round INTEGER, attempt_id TEXT,
  recipient TEXT NOT NULL, question_key TEXT NOT NULL, text TEXT NOT NULL, options_json TEXT,
  state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'withdrawn')),
  answer TEXT, answered_by TEXT, answered_at TEXT, withdrawn_reason TEXT, created_at TEXT NOT NULL,
  UNIQUE (project_id, recipient, question_key),
  CHECK ((state = 'answered') = (answered_at IS NOT NULL)),
  FOREIGN KEY (project_id, task_id) REFERENCES task_numbers(project_id, task_id),
  FOREIGN KEY (project_id, task_id, run_id) REFERENCES task_runs(project_id, task_id, id),
  FOREIGN KEY (project_id, task_id, attempt_id) REFERENCES task_attempts(project_id, task_id, id));
CREATE INDEX IF NOT EXISTS task_questions_task ON task_questions (project_id, task_id, state);
CREATE TABLE IF NOT EXISTS task_decisions (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, run_id TEXT, round INTEGER, attempt_id TEXT,
  kind TEXT NOT NULL, code_sha TEXT, criteria_version INTEGER, note TEXT,
  undoes_id TEXT REFERENCES task_decisions(id), undo_until TEXT, actor TEXT NOT NULL, at TEXT NOT NULL,
  FOREIGN KEY (project_id, task_id) REFERENCES task_numbers(project_id, task_id),
  FOREIGN KEY (project_id, task_id, run_id) REFERENCES task_runs(project_id, task_id, id),
  FOREIGN KEY (project_id, task_id, attempt_id) REFERENCES task_attempts(project_id, task_id, id));
CREATE INDEX IF NOT EXISTS task_decisions_task ON task_decisions (project_id, task_id, at);
`;

export const MIGRATIONS: readonly MigrationStep[] = [
  // 1: основа (`works`, `entries`).
  { version: 1, up: (db) => db.exec(SCHEMA_BASE) },
  // 2: письма в своих таблицах; базу версии 1 (письма в `entries`) здесь же переносят и сверяют (спека хранилища 6.6).
  // Перенос читает работы вместе с `incarnation`, поэтому базе версии 1 номера создания выдаются до него.
  {
    version: 2,
    up: (db) => {
      db.exec(SCHEMA_LETTERS);
      upgradeIncarnationsOnce(db);
      upgradeLettersSchema(db);
    },
  },
  // 3: durable-номера создания работ (базам версии 2; пройденным через шаг 2 уже выданы).
  { version: 3, up: upgradeIncarnationsOnce },
  // 4: durable jobs и карточки Assistant Core (спека 2026-11-03, задача C2).
  { version: 4, up: (db) => db.exec(SCHEMA_ASSISTANT_CORE) },
  // 5: канонические уведомления и durable outbox (спека 2026-11-03, задача T1).
  { version: 5, up: (db) => db.exec(SCHEMA_NOTIFICATIONS) },
  // 6: флаг «экран показал финал job» переживает рестарт (спека 2026-11-03, C2); колонку `outcome` он не занимает.
  {
    version: 6,
    up: (db) => {
      // Шаг повторяем на базе с опущенной версией: колонка, что уже есть, не добавляется второй раз.
      const has = db.prepare('PRAGMA table_info(assistant_jobs)').all().some((column) => column['name'] === 'delivered_inline');
      if (!has) db.exec('ALTER TABLE assistant_jobs ADD COLUMN delivered_inline INTEGER NOT NULL DEFAULT 0');
    },
  },
  // 7: учёт голосовых сессий GPT-Live (спека 2026-11-03, B2).
  { version: 7, up: (db) => db.exec(SCHEMA_VOICE_USAGE) },
  // 8: долговечные разговоры помощника (спека 2026-11-03, C1).
  { version: 8, up: (db) => db.exec(SCHEMA_ASSISTANT_CONVERSATIONS) },
  // 9: Request голосовых поручений и отметки доставки (спека 2026-11-04, T2).
  { version: 9, up: (db) => db.exec(SCHEMA_ASSISTANT_REQUESTS) },
  // 10: итог job (`JobResult`: ответ, карточки и вызовы инструментов, что записал хост; план голоса, T1).
  {
    version: 10,
    up: (db) => {
      const has = db.prepare('PRAGMA table_info(assistant_jobs)').all().some((column) => column['name'] === 'result_json');
      if (!has) db.exec('ALTER TABLE assistant_jobs ADD COLUMN result_json TEXT');
    },
  },
  // 11: итог `link_request` голосового Request: независимый или вытесняющий; пока `link_kind` пуст, связь не определена (T5).
  {
    version: 11,
    up: (db) => {
      const have = new Set(db.prepare('PRAGMA table_info(assistant_requests)').all().map((column) => column['name']));
      if (!have.has('link_kind')) db.exec('ALTER TABLE assistant_requests ADD COLUMN link_kind TEXT');
      if (!have.has('link_supersedes_json')) db.exec('ALTER TABLE assistant_requests ADD COLUMN link_supersedes_json TEXT');
      if (!have.has('link_reason')) db.exec('ALTER TABLE assistant_requests ADD COLUMN link_reason TEXT');
      if (!have.has('linked_at')) db.exec('ALTER TABLE assistant_requests ADD COLUMN linked_at INTEGER');
    },
  },
  // 12: локальная телеметрия голоса (спека 2026-11-04, §11, T6).
  { version: 12, up: (db) => db.exec(SCHEMA_VOICE_TELEMETRY) },
  // 13: итоги Decisions эмоции в телеметрии голоса (V2): решения, отклонённые, входные токены, флаг запасного варианта.
  {
    version: 13,
    up: (db) => {
      const have = new Set(db.prepare('PRAGMA table_info(voice_telemetry)').all().map((column) => column['name']));
      for (const [name, type] of VOICE_TELEMETRY_DECISIONS_COLUMNS) if (!have.has(name)) db.exec(`ALTER TABLE voice_telemetry ADD COLUMN ${name} ${type}`);
    },
  },
  // 14: контекст разговора телефона у job (`jobs.submit` с `context`, m-3629): JSON реплик, nullable.
  {
    version: 14,
    up: (db) => {
      const has = db.prepare('PRAGMA table_info(assistant_jobs)').all().some((column) => column['name'] === 'context_json');
      if (!has) db.exec('ALTER TABLE assistant_jobs ADD COLUMN context_json TEXT');
    },
  },
  // 15: автономные карточки помощника (спека автономии §5.3): ход исполнения (JSON по шагам) и кому достался итог.
  // У карточек, решённых кликом, оба столбца пусты.
  {
    version: 15,
    up: (db) => {
      const have = new Set(db.prepare('PRAGMA table_info(assistant_cards)').all().map((column) => column['name']));
      if (!have.has('progress_json')) db.exec('ALTER TABLE assistant_cards ADD COLUMN progress_json TEXT');
      if (!have.has('result_state')) db.exec('ALTER TABLE assistant_cards ADD COLUMN result_state TEXT');
    },
  },
  // 16: структурный итог автономного действия (JSON: статус, эффекты, можно ли повторять, причина); у клика — пусто.
  {
    version: 16,
    up: (db) => {
      const has = db.prepare('PRAGMA table_info(assistant_cards)').all().some((column) => column['name'] === 'result_json');
      if (!has) db.exec('ALTER TABLE assistant_cards ADD COLUMN result_json TEXT');
    },
  },
  // 17: запуски и расписания агентов Parley (план агентов, задача 3.1): таблицы пока пусты, читает и пишет их хост позже.
  { version: 17, up: (db) => db.exec(SCHEMA_AGENT_RUNS) },
  // 18: записи диспетчера доски (план доски, задача 1.2): таблицы пока пусты, читает и пишет их хост позже.
  { version: 18, up: (db) => db.exec(SCHEMA_BOARD_DISPATCH) },
  // 19: связь запуска диспетчера с расписанием (Agents v2, задача 7.1).
  {
    version: 19,
    up: (db) => {
      db.exec(SCHEMA_BOARD_DISPATCH);
      const has = db.prepare('PRAGMA table_info(board_dispatch)').all().some((column) => column['name'] === 'schedule_id');
      if (!has) db.exec('ALTER TABLE board_dispatch ADD COLUMN schedule_id TEXT');
    },
  },
  // 20: снимок пробного запуска агента без файла в каталоге (Agents v2, задача 8.1). Таблиц шага 17 у базы может не быть.
  {
    version: 20,
    up: (db) => {
      db.exec(SCHEMA_AGENT_RUNS);
      const has = db.prepare('PRAGMA table_info(agent_runs)').all().some((column) => column['name'] === 'draft_text');
      if (!has) db.exec('ALTER TABLE agent_runs ADD COLUMN draft_text TEXT');
    },
  },
  // 21: живые шаги и заметки запуска (Agents v2, задача 9.1).
  { version: 21, up: (db) => db.exec(SCHEMA_AGENT_RUN_STEPS) },
  // 22: правила времени и колонок (Agents v2, задача 10.1).
  {
    version: 22,
    up: (db) => {
      ensureAgentScheduleColumns(db, AGENT_SCHEDULE_COLUMNS);
      db.exec('CREATE INDEX IF NOT EXISTS board_dispatch_schedule ON board_dispatch (schedule_id, created_at)');
    },
  },
  // 23: копия агента `own` в записи диспетчера (Agents v2, задача 11.4): путь, `base`, начало захвата, ветка, число файлов.
  { version: 23, up: ensureBoardDispatchSchema },
  // 24: явное согласие на полные права сессионного таймера; старым строкам остаётся NULL.
  { version: 24, up: ensureAgentScheduleSchema },
  { version: 25, up: (db) => db.exec(SCHEMA_GUEST) },
  { version: 26, up: (db) => {
    if (!db.prepare('PRAGMA table_info(guest_messages)').all().some(row => row['name'] === 'is_public')) db.exec(`
      ALTER TABLE guest_messages ADD COLUMN is_public INTEGER NOT NULL DEFAULT 0 CHECK(is_public IN (0,1));
      UPDATE guest_messages SET is_public = 1 WHERE EXISTS (SELECT 1 FROM guest_sessions s
        WHERE s.instance_id = guest_messages.instance_id AND guest_messages.seq >= s.shared_seq
        AND guest_messages.seq < COALESCE(s.closed_seq, 9007199254740991));
    `);
    db.exec(`CREATE TABLE IF NOT EXISTS guest_turns (
      instance_id TEXT NOT NULL, message_seq INTEGER NOT NULL, id TEXT NOT NULL,
      prompt_id TEXT, outcome TEXT NOT NULL CHECK(outcome IN ('sending','submitted','refused','unknown','done','interrupted')),
      PRIMARY KEY(instance_id, id), UNIQUE(instance_id, prompt_id), UNIQUE(instance_id, message_seq),
      FOREIGN KEY(instance_id, message_seq) REFERENCES guest_messages(instance_id, seq) ON DELETE CASCADE);
    `);
  } },
  // 27: новый раунд гостевой сессии после Finish (G26). Граница раунда скрывает старые ходы и реплики
  // новому гостю; результаты прошлых раундов сохраняются, а не перезаписываются.
  { version: 27, up: (db) => {
    if (!db.prepare('PRAGMA table_info(guest_sessions)').all().some(row => row['name'] === 'round_seq')) {
      db.exec('ALTER TABLE guest_sessions ADD COLUMN round_seq INTEGER');
    }
    if (!db.prepare('PRAGMA table_info(guest_sessions)').all().some(row => row['name'] === 'previous_results_json')) {
      db.exec("ALTER TABLE guest_sessions ADD COLUMN previous_results_json TEXT NOT NULL DEFAULT '[]'");
    }
  } },
  // 28: владение Finish/Close/Resume и снимок незавершённого Resume переживают рестарт Host.
  { version: 28, up: (db) => {
    if (!db.prepare('PRAGMA table_info(guest_sessions)').all().some(row => row['name'] === 'operation_json')) {
      db.exec('ALTER TABLE guest_sessions ADD COLUMN operation_json TEXT');
    }
  } },
  // 29: доступ к обычной сессии по ссылке: ссылка, вошедшие люди и их сообщения.
  { version: 29, up: (db) => db.exec(SCHEMA_SESSION_LINKS) },
  // 30: гостевая сессия, ставшая обычной, сохраняет записи гостевого чата: строка помечена `retired`, и её не находят.
  { version: 30, up: (db) => {
    if (!db.prepare('PRAGMA table_info(guest_sessions)').all().some(row => row['name'] === 'retired')) {
      db.exec('ALTER TABLE guest_sessions ADD COLUMN retired INTEGER NOT NULL DEFAULT 0');
    }
  } },
  // 31: признак общего браузера по ссылке на сессию.
  { version: 31, up: (db) => db.exec(SCHEMA_SESSION_LINK_BROWSER) },
  // 32: идентичность проекта задач, номера и журнал событий (этап 5, задача 5.2а): таблицы пока пусты.
  { version: 32, up: (db) => db.exec(SCHEMA_TASK_EVENTS) },
  // 33: хранилище задач (этап 5, задача 5.3б): карточки, режим проекта, предложения, квитанции команд и доставка.
  { version: 33, up: (db) => {
    addColumns(db, TASK_STORE_COLUMNS);
    db.exec(SCHEMA_TASK_STORE);
  } },
  // 34: назначения задач с единственным открытым резервом на карточку (этап 5, задача 5.3г.1).
  { version: 34, up: (db) => db.exec(SCHEMA_TASK_RUNS) },
  // 35: снимки и журналы перевода проекта в базу и обратно (этап 5, задача 5.3е.2).
  { version: 35, up: (db) => db.exec(SCHEMA_TASK_TRANSFERS) },
  // 36: флоу — предложения, попытки, сдачи, критерии и проверки, вопросы и решения (этап 7, задача 7.2а).
  { version: 36, up: (db) => {
    addColumns(db, FLOW_COLUMNS);
    db.exec(SCHEMA_FLOW);
  } },
  // 37: метки, подзадачи, связи и документы задач (доска, Х6–Х9).
  { version: 37, up: (db) => db.exec(SCHEMA_TASK_EXTRAS) },
  // 38: изменения и предложения агентов в Agents (этап 4, задача 4.2в).
  { version: 38, up: (db) => db.exec(SCHEMA_AGENT_CHANGES) },
  // 39: сохранённые виды доски и мягкий лимит колонки (доска, Х10).
  { version: 39, up: (db) => {
    addColumns(db, TASK_VIEW_COLUMNS);
    db.exec(SCHEMA_TASK_VIEWS);
  } },
  // 40: цели, циклы и снимки их отчётов, пояс и порог застоя проекта (этап 8, задача 8.0а).
  { version: 40, up: (db) => {
    db.exec(SCHEMA_TASK_PLANNING);
    addColumns(db, TASK_PLANNING_COLUMNS);
    db.exec(TASK_GOAL_DOCUMENTS);
    db.prepare('UPDATE task_projects SET time_zone = ? WHERE time_zone IS NULL').run(computerZone());
  } },
  { version: 41, up: (db) => db.exec(SCHEMA_TASK_ATTENTION) },
  // 42: расход по агентам (этап 8, задача 8.4б).
  { version: 42, up: (db) => db.exec(SCHEMA_TASK_USAGE) },
  // 43: с какого момента запуск команды ждёт человека (этап 8, задача 8.1в): новая остановка не прячется за старой отсрочкой.
  { version: 43, up: (db) => addColumns(db, [['task_runs', 'waiting_since', 'TEXT']]) },
  // 44: части, на которые команда поделила задачу (этап 7, задача 7.9а.1).
  { version: 44, up: (db) => addColumns(db, [['task_runs', 'parts_json', 'TEXT']]) },
  // 45: части задачи делают одновременно — попытка одна на часть, а не на запуск; размер копии нужен, чтобы хватило диска
  // (этап 7, задача 7.9в).
  { version: 45, up: (db) => {
    addColumns(db, [['task_attempts', 'copy_bytes', 'INTEGER']]);
    db.exec(`DROP INDEX IF EXISTS task_attempts_active;
CREATE UNIQUE INDEX task_attempts_active ON task_attempts (run_id, part) WHERE ended_at IS NULL AND run_id IS NOT NULL;`);
  } },
  // 46: настройки Flow проекта (план 2026-12-24, §7.8; задача 7.6б) — JSON; NULL — всё по умолчанию.
  { version: 46, up: (db) => addColumns(db, [['task_projects', 'flow_settings', 'TEXT']]) },
];

export const WORK_DB_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

/**
 * Прогоняет шаги, которых в базе ещё нет, каждый в своей `BEGIN IMMEDIATE` транзакции вместе с подъёмом `user_version`:
 * упал шаг — откатились и его таблицы, и версия, база остаётся на предыдущем шаге. Версия читается под замком записи,
 * поэтому второй процесс, дождавшийся замка, видит уже поднятую версию и шаг пропускает.
 */
export function runMigrations(db: DatabaseSync, steps: readonly MigrationStep[] = MIGRATIONS): void {
  // Быстрый путь: база уже на последнем шаге — замок записи не берём. Под замком версия всё равно перечитывается.
  const last = steps[steps.length - 1];
  if (!last || userVersion(db) >= last.version) return;
  for (const step of steps) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (userVersion(db) < step.version) {
        step.up(db);
        db.exec(`PRAGMA user_version = ${step.version}`);
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Транзакции уже нет (COMMIT не прошёл или SQLite откатила сама): причина — исходная ошибка, её и бросаем.
      }
      throw error;
    }
  }
}

/** Добавляет столбцы, которых ещё нет: шаг повторяют и на базе с опущенной версией. */
function addColumns(db: DatabaseSync, columns: readonly (readonly [table: string, name: string, type: string])[]): void {
  for (const [table, name, type] of columns) {
    const has = db.prepare(`PRAGMA table_info(${table})`).all().some((column) => column['name'] === name);
    if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
}

/** Номера создания выдаются один раз: у базы, где колонка уже есть (прошла шаг 2 с версии 1 или нового дома), шаг пропускается. */
function upgradeIncarnationsOnce(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(works)').all();
  if (!columns.some((column) => column['name'] === 'incarnation')) upgradeIncarnations(db);
}

interface Opened {
  file: string;
  db: DatabaseSync;
}

let opened: Opened | undefined;

/**
 * Дескриптор базы текущего `parleyHome()`. Кэшируется по пути; когда дом меняется (тесты меняют `PARLEY_HOME`
 * между тестами), прежняя база закрывается и открывается другая.
 */
export function workDb(): DatabaseSync {
  const file = path.join(parleyHome(), WORK_DB_FILE);
  if (opened?.file === file) return opened.db;
  closeWorkDb();
  mkdirSync(path.dirname(file), { recursive: true });
  createPrivateFile(file);
  const db = new Database(file);
  try {
    prepare(db);
  } catch (error) {
    db.close();
    throw error;
  }
  opened = { file, db };
  return db;
}

/**
 * Файл базы заводится с правами 0600 до того, как SQLite его откроет: в нём переписка всех проектов (спека хранилища 6.1),
 * а `-wal` и `-shm` SQLite создаёт с правами самой базы. Уже существующий файл не трогается.
 */
function createPrivateFile(file: string): void {
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** База в памяти со всей схемой: для тестов и для сервисов, которым хранилище ещё не передали. */
export function openMemoryDb(): DatabaseSync {
  const db = new Database(':memory:');
  runMigrations(db);
  return db;
}

/** Закрывает базу, если она открыта: для тестов и остановки хоста. Повторный вызов ничего не делает. */
export function closeWorkDb(): void {
  const current = opened;
  opened = undefined;
  current?.db.close();
}

/**
 * Настройки соединения и схема. Сначала `busy_timeout`: остальные PRAGMA и создание схемы тоже могут упереться
 * в замок другого процесса (CLI агента открывает ту же базу). Схему ведёт реестр `MIGRATIONS`.
 */
function prepare(db: DatabaseSync): void {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');

  runMigrations(db);
  // Индекс отправителя чинится и у баз, где он пропал: `IF NOT EXISTS` у целой базы ничего не делает.
  // База новее кода (user_version выше известной) остаётся нетронутой: схему там ведёт более новый код.
  if (userVersion(db) <= WORK_DB_SCHEMA_VERSION) db.exec(MESSAGES_SENDER_INDEX);
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}
