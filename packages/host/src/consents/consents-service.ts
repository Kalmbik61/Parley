import { hostText } from '../host-text.js';
/**
 * Согласия человека на папку (спека 2026-10-21, 4.2 и 4.4): запуск Codex в проекте без записи в `trust.json`
 * останавливается до решения, а хост хранит карточку «доверять ли папке агентам» и удержанные запуски. Карточка одна
 * на папку: второй запуск в том же проекте добавляет к ней своё удержание. `allow` пишет `trust.json` и продолжает все
 * удержанные запуски, `deny` отказывает им. Состояние — `<home>/consents.json`, переживает перезапуск хоста: таймаута
 * у согласия нет.
 *
 * Запись файла синхронная и атомарная (`<файл>.<uuid>.tmp` с 0600 + `rename`, образец — `telegram/state.ts`): методы
 * сервиса (`request`) отвечают сразу, а очередь записей не нужна.
 */

import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { matchesMcpElicitationFields, MCP_ELICITATION_CONSENT_PREFIX, refKey } from '@parley/protocol';
import type { AgentSwitchCard, ConsentCard, ConsentDecision, FolderTrustCard, McpCallCard, McpElicitationCard, McpElicitationValues, ProjectMcpCard, RoleChange, RoleChangeAck, SessionRef, TrustRecord } from '@parley/protocol';
import type { HostContext } from '../context.js';
import { HostError } from '../errors.js';
import type { McpConsentStore } from './project-mcp.js';

/** Запуск, остановленный до согласия: его продолжает или отвергает решение человека. */
export interface HeldLaunch {
  ref: SessionRef;
  mode: 'launch' | 'resume';
  /** Кто просил запуск (`LaunchChoice.by`): продолжение просит его от имени того же актёра. */
  by: string;
}

export interface ConsentChange {
  upsert: ConsentCard[];
  removed: string[];
}

type LiveMcpCard = McpCallCard | McpElicitationCard;
type LiveFields = 'id' | 'kind' | 'projectPath' | 'at' | 'state';
type ElicitationInput<C = McpElicitationCard> = C extends McpElicitationCard ? Omit<C, LiveFields> : never;
export type McpElicitationAnswer = { action: 'accept'; content?: McpElicitationValues } | { action: 'decline' | 'cancel' };
type DecisionResult = { applied: boolean; state: ConsentCard['state'] };

export interface ConsentsService {
  /** Только ждущие карточки. */
  list(): ConsentCard[];
  /** Ждущая карточка держит запуск этой сессии: только чтение. */
  heldFor(ref: SessionRef): boolean;
  /** The held launch is withdrawn (its session is gone or refused): the holds of `ref` go, and a card without holds with them. */
  release(ref: SessionRef): void;
  /** Одна карточка на `folder`: второй запрос добавляет удержание к ждущей карточке. */
  request(
    input: { projectPath: string; folder: string; requestedBy: FolderTrustCard['requestedBy'] },
    hold: HeldLaunch,
  ): ConsentCard;
  /**
   * Просьба агента продолжить сессию на другом провайдере (`request_agent_switch`): карточка `agent-switch`, ничего
   * больше не меняется. Повтор той же просьбы (цель, провайдер, модель), пока карточка ждёт, — та же карточка.
   */
  requestSwitch(input: Omit<AgentSwitchCard, 'id' | 'kind' | 'projectPath' | 'at' | 'state'>): ConsentCard;
  /**
   * Новые серверы MCP из `.mcp.json` перед запуском Claude (спека 2026-11-02, 7): одна карточка `project-mcp` на репозиторий,
   * второй запуск добавляет к ней своё удержание и недостающие серверы (`revision` растёт). Запуск ждёт решения человека.
   * Серверы, о которых решение уже записано (человек решил, пока запуск шёл), в карточку не попадают; не осталось ни
   * одного — `null`: спрашивать нечего, запуск идёт сразу.
   */
  requestProjectMcp(
    input: { projectPath: string; repo: string; servers: ProjectMcpCard['servers']; requestedBy: ProjectMcpCard['requestedBy'] },
    hold: HeldLaunch,
  ): ConsentCard | null;
  /** Согласие живого вызова. Не переживает отмену вызова или перезапуск хоста. */
  requestMcpCall(
    input: Omit<McpCallCard, 'id' | 'kind' | 'projectPath' | 'at' | 'state'>,
    signal: AbortSignal,
    persistAllow?: () => Promise<void>,
  ): Promise<'allow' | 'deny'>;
  requestMcpElicitation(input: ElicitationInput, signal: AbortSignal): Promise<McpElicitationAnswer>;
  /**
   * `by` — откуда пришло решение (запись в `trust.json`); окно и остров — `window`. Второе решение по той же
   * карточке — `applied: false`. Продолжение или отказ удержанных запусков идут в фоне: ответ не ждёт запуска
   * процессов. `enabled` — только для `project-mcp`: пары имя и отпечаток ровно из нынешней карточки; несовпавшая пара —
   * `bad_request`, до всякого изменения. `roleChange` — смена роли, которую человек видел на карточке `agent-switch`
   * (спека 2026-11-12, 2.4): `allow` карточки, теряющей read-only, без совпадающей смены — `bad_request`, карточка ждёт.
   */
  decide(
    id: string,
    decision: ConsentDecision,
    by?: TrustRecord['by'],
    enabled?: ReadonlyArray<{ name: string; fingerprint: string }>,
    revision?: number,
    roleChange?: RoleChangeAck,
    elicitationValues?: McpElicitationValues,
  ): Promise<DecisionResult>;
  onChange(listener: (change: ConsentChange) => void): () => void;
  stop(): void;
}

export interface ConsentsDeps {
  home: string;
  host: Pick<HostContext, 'broadcast' | 'log'>;
  /** Завершает запуск по расписанию, если инструменту потребовалось решение человека. */
  refuseScheduledPrompt?(ref: SessionRef, kind: 'approval' | 'question'): boolean;
  trust: { grant(folder: string, by: TrustRecord['by']): Promise<unknown> };
  /** Решения о серверах MCP (`mcp-consent.json`): сюда решение `project-mcp` записывается перед продолжением запуска. */
  projectMcp?: Pick<McpConsentStore, 'record' | 'lookup'>;
  continueLaunch(hold: HeldLaunch): Promise<void>;
  refuseLaunch(hold: HeldLaunch): Promise<void>;
  /** Замена агента от имени человека: `allow` карточки `agent-switch` (`requestId` — id карточки). */
  switchAgent(
    ref: SessionRef,
    request: { requestId: string; provider: string; model?: string; force?: boolean; by: string; roleChange?: RoleChangeAck },
  ): Promise<unknown>;
  /** Письмо `parley` просившему агенту: отказ человека или ошибка замены. */
  tellRequester(ref: SessionRef, to: string, text: string): Promise<void>;
  /** Уведомление окну: замена, которую человек разрешил, не удалась. */
  noticeFailure(ref: SessionRef, text: string): void;
  /** Держать больше нечего: сессия уже жива, закрыта или исчезла. На старте такие удержания снимаются. */
  isLive(ref: SessionRef): Promise<boolean>;
}

interface PendingMcpConsent {
  card: LiveMcpCard;
  decide(decision: ConsentDecision, values?: McpElicitationValues): Promise<DecisionResult>;
  cancel(reason: unknown): void;
}

type StoredConsent = Exclude<ConsentCard, LiveMcpCard>;

interface ConsentsFile {
  version: 1;
  /** Последний выданный номер карточки: сквозной счёт переживает обрезку решённых карточек. */
  seq: number;
  cards: StoredConsent[];
  holds: Record<string, HeldLaunch[]>;
}

/** Решённых карточек в файле остаётся столько, чтобы второе нажатие получало «уже решено», а файл не рос. */
const DECIDED_KEPT = 50;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function validRef(value: unknown): value is SessionRef {
  return (
    isRecord(value) &&
    typeof value['projectPath'] === 'string' &&
    typeof value['workId'] === 'string' &&
    typeof value['sessionId'] === 'string'
  );
}

function validHold(value: unknown): value is HeldLaunch {
  return (
    isRecord(value) &&
    validRef(value['ref']) &&
    (value['mode'] === 'launch' || value['mode'] === 'resume') &&
    typeof value['by'] === 'string'
  );
}

function validRoleChange(value: unknown): value is RoleChange {
  return (
    isRecord(value) &&
    typeof value['from'] === 'string' &&
    (value['to'] === null || typeof value['to'] === 'string') &&
    typeof value['readOnlyLost'] === 'boolean' &&
    typeof value['text'] === 'string'
  );
}

function validCard(value: unknown): value is StoredConsent {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['projectPath'] === 'string' &&
    isRecord(value['requestedBy']) &&
    typeof value['at'] === 'string' &&
    (value['state'] === 'pending' || value['state'] === 'allowed' || value['state'] === 'denied') &&
    (value['kind'] === 'agent-switch'
      ? validRef(value['ref']) &&
        typeof value['provider'] === 'string' &&
        typeof value['providerLabel'] === 'string' &&
        (value['model'] === null || typeof value['model'] === 'string') &&
        typeof value['reason'] === 'string' &&
        typeof value['requestedBy']['sessionId'] === 'string' &&
        (value['roleChange'] === undefined || validRoleChange(value['roleChange']))
      : value['kind'] === 'project-mcp'
        ? value['version'] === 1 &&
          Number.isInteger(value['revision']) &&
          (value['revision'] as number) >= 1 &&
          typeof value['repo'] === 'string' &&
          Array.isArray(value['servers']) &&
          value['servers'].every(
            (server) => isRecord(server) && typeof server['name'] === 'string' && typeof server['fingerprint'] === 'string' && typeof server['command'] === 'string',
          )
        : value['kind'] === 'folder-trust' && typeof value['folder'] === 'string')
  );
}

const cardNumber = (id: string): number => {
  const match = /^c-(\d+)$/.exec(id);
  return match === null ? 0 : Number(match[1]);
};

export function createConsentsService(deps: ConsentsDeps): ConsentsService {
  const file = path.join(deps.home, 'consents.json');
  const listeners = new Set<(change: ConsentChange) => void>();
  let stopped = false;
  const state = load();
  const liveMcp = new Map<string, PendingMcpConsent>();

  function load(): ConsentsFile {
    const empty: ConsentsFile = { version: 1, seq: 0, cards: [], holds: {} };
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      // Файла нет — первый запуск; прочее — битый файл: начинаем с пустого, человека спросят ещё раз.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        deps.host.log.warn('consents: файл повреждён, начинаем с пустого', { error: String(error) });
      }
      return empty;
    }
    if (!isRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['cards'])) {
      deps.host.log.warn('consents: неожиданная форма файла, начинаем с пустого');
      return empty;
    }
    const cards = parsed['cards'].filter(validCard);
    const holdsRaw = isRecord(parsed['holds']) ? parsed['holds'] : {};
    const holds: Record<string, HeldLaunch[]> = {};
    for (const card of cards) {
      const list = holdsRaw[card.id];
      if (card.state === 'pending' && Array.isArray(list)) holds[card.id] = list.filter(validHold);
    }
    const seq = Math.max(
      typeof parsed['seq'] === 'number' ? parsed['seq'] : 0,
      ...cards.map((card) => cardNumber(card.id)),
    );
    return { version: 1, seq, cards, holds };
  }

  function save(): void {
    try {
      mkdirSync(deps.home, { recursive: true, mode: 0o700 });
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
        chmodSync(tmp, 0o600);
        renameSync(tmp, file);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    } catch (error) {
      deps.host.log.warn('consents: файл не записан', { error: String(error) });
    }
  }

  function emit(change: ConsentChange): void {
    if (stopped) return;
    deps.host.broadcast('consents.changed', change);
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        deps.host.log.warn('consents: подписчик упал', { error: String(error) });
      }
    }
  }

  const pending = (): StoredConsent[] => state.cards.filter((card) => card.state === 'pending');

  /** Решённые карточки старше последних `DECIDED_KEPT` забываются. */
  function trimDecided(): void {
    const decided = state.cards.filter((card) => card.state !== 'pending');
    const drop = new Set(decided.slice(0, Math.max(0, decided.length - DECIDED_KEPT)).map((card) => card.id));
    if (drop.size > 0) state.cards = state.cards.filter((card) => !drop.has(card.id));
  }

  /**
   * Старт хоста: удержания сессий, которым держать нечего (уже живы, закрыты, исчезли), снимаются; карточка без
   * удержаний — тоже. Идёт в фоне — сервис отвечает сразу; сбой проверки оставляет удержание на месте.
   */
  async function prune(): Promise<void> {
    const snapshot = pending().map((card) => ({ id: card.id, holds: [...(state.holds[card.id] ?? [])] }));
    const gone = new Map<string, Set<string>>();
    for (const item of snapshot) {
      for (const hold of item.holds) {
        const live = await deps.isLive(hold.ref).catch(() => false);
        if (!live) continue;
        const keys = gone.get(item.id) ?? new Set<string>();
        keys.add(`${refKey(hold.ref)}\0${hold.mode}`);
        gone.set(item.id, keys);
      }
    }
    if (stopped) return;
    const removed: string[] = [];
    for (const [id, keys] of gone) {
      const card = state.cards.find((candidate) => candidate.id === id);
      if (card === undefined || card.state !== 'pending') continue;
      const left = (state.holds[id] ?? []).filter((hold) => !keys.has(`${refKey(hold.ref)}\0${hold.mode}`));
      if (left.length > 0) {
        state.holds[id] = left;
        continue;
      }
      state.cards = state.cards.filter((candidate) => candidate.id !== id);
      delete state.holds[id];
      removed.push(id);
    }
    if (removed.length === 0 && gone.size === 0) return;
    save();
    if (removed.length > 0) emit({ upsert: [], removed });
  }

  void prune().catch((error: unknown) => {
    deps.host.log.warn('consents: сверка удержаний не удалась', { error: String(error) });
  });

  async function run(label: string, hold: HeldLaunch, action: (hold: HeldLaunch) => Promise<void>): Promise<void> {
    try {
      await action(hold);
    } catch (error) {
      deps.host.log.warn(`consents: ${label} удержанного запуска не удалось`, { ref: hold.ref, error: String(error) });
    }
  }

  /** Исход карточки `agent-switch`: `allow` — замена от имени человека, `deny` — письмо просившему. */
  async function answerSwitch(card: AgentSwitchCard, decision: 'allow' | 'deny'): Promise<void> {
    const { ref, requestedBy } = card;
    const target = `@${ref.sessionId.replace('-', '')}`;
    const tell = (text: string): Promise<void> =>
      deps.tellRequester(ref, requestedBy.sessionId, text).catch((error: unknown) => {
        deps.host.log.warn('consents: письмо о замене не записано', { ref, error: String(error) });
      });
    if (decision === 'deny') {
      await tell(`@human declined to continue ${target} on ${card.providerLabel}. Nothing changed.`);
      return;
    }
    try {
      // `allow` — согласие остановить работающего агента (`force`); без модели в карточке умолчание роли не перебивается.
      await deps.switchAgent(ref, {
        requestId: card.id,
        provider: card.provider,
        ...(card.model === null ? {} : { model: card.model }),
        force: true,
        by: requestedBy.sessionId,
        // Смена роли, которую человек разрешил (2.4): хост сверит её с нынешней, иное — отказ замены с текстом.
        ...(card.roleChange === undefined ? {} : { roleChange: { from: card.roleChange.from, to: card.roleChange.to } }),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      deps.host.log.warn('consents: замена агента не удалась', { ref, error: reason });
      deps.noticeFailure(ref, `continuing ${ref.sessionId} on ${card.providerLabel} failed: ${reason}`);
      await tell(`@human allowed continuing ${target} on ${card.providerLabel}, but the switch failed: ${reason}`);
    }
  }

  function holdMcp<T>(
    card: LiveMcpCard,
    signal: AbortSignal,
    decide: (decision: ConsentDecision, values: McpElicitationValues | undefined, answer: (result: T) => boolean) => Promise<DecisionResult>,
  ): Promise<T> {
    signal.throwIfAborted();
    if (stopped) throw new Error('MCP consent is no longer available.');
    return new Promise((resolve, reject) => {
      const finish = (): boolean => {
        if (!liveMcp.delete(card.id)) return false;
        signal.removeEventListener('abort', abort);
        emit({ upsert: [], removed: [card.id] });
        return true;
      };
      const cancel = (reason: unknown): void => { if (finish()) reject(reason); };
      const abort = (): void => cancel(signal.reason);
      liveMcp.set(card.id, {
        card, cancel,
        decide: (decision, values) => decide(decision, values, result => {
          if (!finish()) return false;
          resolve(result);
          return true;
        }),
      });
      signal.addEventListener('abort', abort, { once: true });
      emit({ upsert: [{ ...card }], removed: [] });
    });
  }

  function refuseScheduledApproval(ref: SessionRef): void {
    if (deps.refuseScheduledPrompt?.(ref, 'approval') === true) {
      throw new HostError('conflict', hostText('boardScheduledApprovalDenied'));
    }
  }

  return {
    heldFor: (ref) => pending().some((card) => (state.holds[card.id] ?? []).some((hold) => refKey(hold.ref) === refKey(ref))),
    release(ref) {
      const removed: string[] = [];
      let changed = false;
      for (const card of pending()) {
        const holds = state.holds[card.id] ?? [];
        const left = holds.filter((hold) => refKey(hold.ref) !== refKey(ref));
        if (left.length === holds.length) continue;
        changed = true;
        if (left.length > 0) { state.holds[card.id] = left; continue; }
        state.cards = state.cards.filter((candidate) => candidate.id !== card.id);
        delete state.holds[card.id];
        removed.push(card.id);
      }
      if (!changed) return;
      save();
      if (removed.length > 0) emit({ upsert: [], removed });
    },
    list: () => [...pending(), ...[...liveMcp.values()].map(({ card }) => card)].map((card) => ({ ...card })),

    request(input, hold) {
      const existing = pending().find((card) => card.kind === 'folder-trust' && card.folder === input.folder);
      if (existing !== undefined) {
        const holds = state.holds[existing.id] ?? [];
        const same = (candidate: HeldLaunch): boolean =>
          refKey(candidate.ref) === refKey(hold.ref) && candidate.mode === hold.mode;
        if (!holds.some(same)) {
          state.holds[existing.id] = [...holds, hold];
          save();
        }
        return { ...existing };
      }
      state.seq += 1;
      const card: FolderTrustCard = {
        id: `c-${String(state.seq).padStart(2, '0')}`,
        kind: 'folder-trust',
        folder: input.folder,
        projectPath: input.projectPath,
        requestedBy: input.requestedBy,
        at: new Date().toISOString(),
        state: 'pending',
      };
      state.cards.push(card);
      state.holds[card.id] = [hold];
      save();
      emit({ upsert: [{ ...card }], removed: [] });
      return { ...card };
    },

    requestSwitch(input) {
      // requestedBy comes from the authenticated caller; input.ref is the target of the switch.
      refuseScheduledApproval({ ...input.ref, sessionId: input.requestedBy.sessionId });
      const existing = pending().find(
        (card) =>
          card.kind === 'agent-switch' &&
          refKey(card.ref) === refKey(input.ref) &&
          card.provider === input.provider &&
          card.model === input.model,
      );
      if (existing !== undefined) return { ...existing };
      state.seq += 1;
      const card: AgentSwitchCard = {
        ...input,
        id: `c-${String(state.seq).padStart(2, '0')}`,
        kind: 'agent-switch',
        projectPath: input.ref.projectPath,
        at: new Date().toISOString(),
        state: 'pending',
      };
      state.cards.push(card);
      save();
      emit({ upsert: [{ ...card }], removed: [] });
      return { ...card };
    },

    requestProjectMcp(input, hold) {
      // Решение могло быть записано, пока запуск готовился (гонка с карточкой, которую только что закрыли): такие серверы
      // не спрашиваем, а если спрашивать нечего — не держим запуск.
      const servers = input.servers.filter((server) => deps.projectMcp?.lookup(input.repo, server.name, server.fingerprint) === undefined);
      if (servers.length === 0) return null;
      const existing = pending().find((card): card is ProjectMcpCard => card.kind === 'project-mcp' && card.repo === input.repo);
      if (existing !== undefined) {
        // Событие — только когда у карточки изменился список серверов; новое удержание окно не касается.
        let changed = false;
        for (const server of servers) {
          if (!existing.servers.some((known) => known.name === server.name && known.fingerprint === server.fingerprint)) {
            // Тот же сервер с другим отпечатком заменяет прежнюю строку: решение будет о нынешнем.
            existing.servers = [...existing.servers.filter((known) => known.name !== server.name), server];
            changed = true;
          }
        }
        const holds = state.holds[existing.id] ?? [];
        const same = (candidate: HeldLaunch): boolean => refKey(candidate.ref) === refKey(hold.ref) && candidate.mode === hold.mode;
        if (!holds.some(same)) state.holds[existing.id] = [...holds, hold];
        if (changed) existing.revision += 1;
        save();
        if (changed) emit({ upsert: [{ ...existing }], removed: [] });
        return { ...existing };
      }
      state.seq += 1;
      const card: ProjectMcpCard = {
        id: `c-${String(state.seq).padStart(2, '0')}`,
        kind: 'project-mcp',
        version: 1,
        revision: 1,
        repo: input.repo,
        servers: servers.map((server) => ({ ...server })),
        projectPath: input.projectPath,
        requestedBy: input.requestedBy,
        at: new Date().toISOString(),
        state: 'pending',
      };
      state.cards.push(card);
      state.holds[card.id] = [hold];
      save();
      emit({ upsert: [{ ...card }], removed: [] });
      return { ...card };
    },

    async requestMcpCall(input, signal, persistAllow) {
      signal.throwIfAborted();
      refuseScheduledApproval(input.ref);
      const card: McpCallCard = {
        ...input, id: `mcp-call-${randomUUID()}`, kind: 'mcp-call', projectPath: input.ref.projectPath,
        at: new Date().toISOString(), state: 'pending',
      };
      let deciding = false;
      return holdMcp<'allow' | 'deny'>(card, signal, async (decision, values, answer) => {
        if (decision === 'cancel' || values !== undefined) throw new HostError('bad_request', 'Not an MCP elicitation card.');
        if (deciding) return { applied: false, state: 'pending' };
        if (card.sampling !== undefined && decision !== 'allow' && decision !== 'deny') {
          throw new HostError('bad_request', 'MCP sampling consent only supports allow or deny.');
        }
        if (decision === 'always-allow') {
          if (persistAllow === undefined) throw new HostError('bad_request', 'This MCP request cannot be always allowed.');
          deciding = true;
          try {
            await persistAllow();
          } finally {
            deciding = false;
          }
        }
        const applied = answer(decision === 'deny' ? 'deny' : 'allow');
        return { applied, state: !applied || decision === 'deny' ? 'denied' : 'allowed' };
      });
    },

    async requestMcpElicitation(input, signal) {
      signal.throwIfAborted();
      if (deps.refuseScheduledPrompt?.(input.ref, 'question') === true) return { action: 'decline' };
      const card: McpElicitationCard = {
        ...input, id: `${MCP_ELICITATION_CONSENT_PREFIX}${randomUUID()}`, kind: 'mcp-elicitation',
        projectPath: input.ref.projectPath, at: new Date().toISOString(), state: 'pending',
      };
      return holdMcp<McpElicitationAnswer>(card, signal, async (decision, values, answer) => {
        if (decision === 'always-allow') throw new HostError('bad_request', 'MCP elicitation cannot be allowed permanently.');
        if (decision !== 'allow' || card.mode === 'url') {
          if (values !== undefined) throw new HostError('bad_request', 'This decision does not take form values.');
          const action = decision === 'allow' ? 'accept' : decision === 'deny' ? 'decline' : 'cancel';
          return { applied: answer({ action }), state: action === 'accept' ? 'allowed' : 'denied' };
        }
        if (values === undefined || !matchesMcpElicitationFields(card.fields, values)) {
          throw new HostError('bad_request', 'Check the required MCP form fields and their values.');
        }
        return { applied: answer({ action: 'accept', content: values }), state: 'allowed' };
      });
    },

    async decide(id, decision, by = 'window', enabled, revision, roleChange, elicitationValues) {
      const live = liveMcp.get(id);
      if (live !== undefined) return live.decide(decision, elicitationValues);
      const card = state.cards.find((candidate) => candidate.id === id);
      // Незнакомая карточка — уже закрытая (решена давно и забыта): «уже решено», а не ошибка.
      if (card === undefined) return { applied: false, state: 'denied' };
      if (decision === 'cancel' || elicitationValues !== undefined) throw new HostError('bad_request', 'Not an MCP elicitation card.');
      if (decision === 'always-allow') throw new HostError('bad_request', 'Only MCP call cards support always allowing a tool.');
      if (card.state !== 'pending') return { applied: false, state: card.state };
      // Потеря read-only разрешается только тем, кто её видел (спека 2026-11-12, 2.4): до всякого изменения, карточка ждёт.
      if (
        card.kind === 'agent-switch' &&
        decision === 'allow' &&
        card.roleChange?.readOnlyLost === true &&
        (roleChange?.from !== card.roleChange.from || roleChange?.to !== card.roleChange.to)
      ) {
        throw new HostError('bad_request', hostText('roleAckInUpdatedWindow', { change: card.roleChange.text }));
      }
      if (card.kind === 'project-mcp') {
        // Включается только то, что человек назвал и что есть в карточке; отказ и ответ без списка — всё выключено.
        // Чужое имя отвергается до любого изменения: карточка остаётся ждать.
        // Решение привязано к тому, что человек видел: имя И отпечаток должны совпасть с нынешней карточкой (список мог
        // смениться, пока он смотрел). Всё остальное в карточке записывается выключенным.
        // Ещё и номер списка: решение о карточке, которую человек видел, а не о той, что стала другой за это время.
        if (revision !== card.revision) throw new HostError('bad_request', hostText('mcpConsentChanged'));
        const pairs = decision === 'allow' ? (enabled ?? []) : [];
        const current = new Map(card.servers.map((server) => [server.name, server.fingerprint]));
        if (pairs.some((pair) => current.get(pair.name) !== pair.fingerprint)) throw new HostError('bad_request', 'Unknown or changed MCP server in the decision');
        const chosen = new Set(pairs.map((pair) => pair.name));
        card.state = decision === 'allow' ? 'allowed' : 'denied';
        // Решение о каждом названном в карточке сервере, и о выключенных тоже: иначе вопрос повторялся бы.
        deps.projectMcp?.record(card.repo, card.servers.map((server) => ({ name: server.name, fingerprint: server.fingerprint, enabled: chosen.has(server.name) })), by);
        const heldLaunches = state.holds[id] ?? [];
        delete state.holds[id];
        trimDecided();
        save();
        // Запуск идёт в любом случае: отказ значит «без этих серверов», а не «без сессии».
        for (const hold of heldLaunches) void run('continuation', hold, deps.continueLaunch);
        emit({ upsert: [], removed: [id] });
        return { applied: true, state: card.state };
      }
      // Решение занимается синхронно: второе нажатие, пришедшее за время записи доверия, получит `applied: false`.
      card.state = decision === 'allow' ? 'allowed' : 'denied';
      if (card.kind === 'agent-switch') {
        // Карточка сама ничего не запускает: замену выполняет только `allow`, и в фоне — как удержанные запуски.
        trimDecided();
        save();
        void answerSwitch(card, decision);
        emit({ upsert: [], removed: [id] });
        return { applied: true, state: card.state };
      }
      if (decision === 'allow') {
        try {
          await deps.trust.grant(card.folder, by);
        } catch (error) {
          card.state = 'pending';
          throw error;
        }
      }
      const holds = state.holds[id] ?? [];
      delete state.holds[id];
      trimDecided();
      save();
      const action = decision === 'allow' ? deps.continueLaunch : deps.refuseLaunch;
      const label = decision === 'allow' ? 'continuation' : 'refusal';
      // В фоне: запуск процесса занимает секунды, а ответ человеку («Done ✓», «Trusted ✓») ждать его не должен.
      for (const hold of holds) void run(label, hold, action);
      emit({ upsert: [], removed: [id] });
      return { applied: true, state: card.state };
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    stop() {
      stopped = true;
      for (const call of liveMcp.values()) call.cancel(new Error('MCP consent was cancelled because the host stopped.'));
      listeners.clear();
    },
  };
}
