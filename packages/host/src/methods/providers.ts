import { hostText } from '../host-text.js';
import {
  CLI_INSTALL_TOOLS,
  claudeTokenSavedAt,
  ClaudeTokenError,
  clearSecret,
  syncApiKeyApproval,
  loadProviders,
  ownCopyKind,
  scheduledSessionAllowed,
  scheduledSessionMinVersion,
  scheduledSessionVersionAllowed,
  providerCompatibilityError,
  providerReadiness,
  providerReadinessError,
  qwenAuthHints,
  readSecret,
  SecretFormatError,
  secretHint,
  selectableModels,
  supportsEffort,
  writeClaudeToken,
  writeSecret,
} from '@parley/core';
import type { KimiAuth } from '../providers/kimi-auth.js';
import type { CliInstallTool, ProviderEntry, SecretId } from '@parley/core';
import type { CustomProviderInfo } from '@parley/protocol';
import { requestLocale, type Handler } from '../context.js';
import { HostError } from '../errors.js';
import type { GlmCheckService } from '../limits/glm-check.js';
import type { LimitsService } from '../limits/limits-service.js';
import { ZaiQuotaError } from '../limits/zai-quota.js';
import type { AuthService } from '../providers/auth-service.js';
import { supportsNativeSignIn } from '../providers/auth-service.js';
import type { CustomCheckService } from '../providers/custom-check.js';
import { serialized } from './custom-providers.js';
import type { CodexCatalog } from '../providers/codex-catalog.js';
import type { OpencodeAuthHint } from '../providers/opencode-auth-hint.js';
import type { OpencodeCatalog } from '../providers/opencode-catalog.js';
import type { QwenCatalog } from '../providers/qwen-catalog.js';
import type { ProviderVersions } from '../providers/versions.js';
import type { CliUpdates } from '../providers/updates.js';
import { UPDATE_COMMANDS, type UpdateCommand } from '../providers/updates.js';
import type { CliUpdateRunner } from '../providers/update-run.js';
import type { CliInstaller } from '../providers/install-run.js';
import { agentRunReason } from '../parley-agents/run-ready.js';
import { OWN_SANDBOX_DEFAULT_GATE, ownSandboxProblem, type OwnSandboxProblem } from '../own-sandbox/run.js';
import { agentModesFor } from '../parley-agents/agent-modes.js';

/**
 * Состояние входа аккаунтов подписки для `providers.list` (спека подписок 5.5): его даёт служба входа, пока её нет —
 * ничего не передаётся, и аккаунт `needs: 'sign-in'`.
 */
export interface AccountAuth {
  /** `true` — вошёл, `false` — нет, `null` — ещё не проверяли. */
  status(id: string): boolean | null;
  /** Идёт ли вход этого аккаунта (процесс жив). */
  signingIn(id: string): boolean;
  grokLoginHint?(): boolean;
}

/**
 * Описание своего провайдера или аккаунта подписки в строке `providers.list` (спека 5.1, подписок 5.1): папка —
 * `runner.configDir`; ключа здесь нет, у аккаунта нет и адреса.
 */
function customInfo(entry: ProviderEntry, signedIn: boolean | null, auth: AccountAuth | undefined): CustomProviderInfo | undefined {
  const folder = entry.runner.configDir;
  if (folder === undefined) return undefined;
  if (entry.custom !== undefined) {
    return {
      preset: entry.custom.preset,
      baseUrl: entry.custom.baseUrl,
      auth: entry.custom.auth,
      models: { ...entry.custom.models },
      contextWindow: entry.custom.contextWindow,
      linkClaude: entry.custom.linkClaude,
      folder,
    };
  }
  if (entry.account === undefined) return undefined;
  return {
    kind: entry.account.kind,
    link: entry.account.link,
    folder,
    signedIn,
    signingIn: auth?.signingIn(entry.id) ?? false,
  };
}

/**
 * `available` — провайдер готов к запуску: команда видна в PATH (или через `PARLEY_*_BIN`-оверрайд
 * (прежний `HARNAS_*_BIN` тоже)), а для GLM подходят версия CLI и сохранённый ключ. `models`,
 * `effort` и `version` — для диалога запуска и строки статуса окна (дизайн комнат, 3.2): что
 * провайдер принимает при запуске решает его шаблон в реестре, версия — проба на старте хоста.
 * Первый ответ ждёт эту пробу (её таймаут короткий), иначе окно, подключившееся сразу за хостом,
 * получило бы пустые версии и до перезапуска их не увидело.
 *
 * `limits` — лимиты подписки провайдера (спека комнат Organic, 3.5); `null`, если данных нет. Их
 * первое чтение хост не ждёт: не готово — придёт событием `providers.limitsChanged`.
 *
 * `check` — исход последней явной проверки сохранённого ключа (`providers.check`), только у провайдера
 * с ключом; читается локально, без сети, и только для нынешнего ключа.
 *
 * `models` у `codex` — из `loadProviders`: каталог самого CLI (`codex debug models`) из `codex-models.json`, пока
 * `providers.json` не задаёт свой список (спека нормалайзера, 5.2). Первую пробу ответ не ждёт: новый каталог
 * придёт событием `providers.changed`, а устаревший список просит обновить в фоне (`refreshIfStale`).
 * `models` у `qwen` — так же, из `qwen-models.json` (проба `qwen --acp`, спека 2026-11-12, 8.4); нет файла — `null`, как раньше.
 * `models` у `opencode` — из `opencode-models.json` (проба `opencode models --standalone`, спека 2026-11-12, 4.7).
 * `argsOverridden` — `args` провайдера взяты из `providers.json`: окно объясняет этим пропавший выбор модели или
 * effort.
 *
 * Аккаунт подписки (спека подписок 5.1, 5.5): `custom` — `{ kind, link, folder, signedIn, signingIn }`, без адреса и ключа;
 * состояние входа даёт `auth`, без неё — `signedIn: null`, и аккаунт `needs: 'sign-in'`.
 */
export function createProvidersList(
  versions?: ProviderVersions,
  limits?: LimitsService,
  glmCheck?: GlmCheckService,
  catalog?: Pick<CodexCatalog, 'refreshIfStale'>,
  customCheck?: CustomCheckService,
  auth?: AccountAuth,
  updates?: Pick<CliUpdates, 'current'> & Partial<Pick<CliUpdates, 'status'>>,
  qwenCatalog?: Pick<QwenCatalog, 'refreshIfStale'>,
  opencodeCatalog?: Pick<OpencodeCatalog, 'refreshIfStale'>,
  opencodeAuth?: Pick<OpencodeAuthHint, 'current' | 'refreshIfStale'>,
  kimiAuth?: Pick<KimiAuth, 'current' | 'refreshIfStale'>,
  kimiCatalog?: Pick<import('../providers/kimi-catalog.js').KimiCatalog, 'refreshIfStale'>,
  installer?: Pick<CliInstaller, 'current'>,
  ownSandbox: () => Promise<OwnSandboxProblem | null> = () => ownSandboxProblem(OWN_SANDBOX_DEFAULT_GATE),
): Handler<'providers.list'> {
  return async (_params, request) => {
    catalog?.refreshIfStale();
    qwenCatalog?.refreshIfStale();
    opencodeCatalog?.refreshIfStale();
    kimiCatalog?.refreshIfStale();
    const registry = await loadProviders();
    await versions?.ready;
    const probes = new Map<string, Promise<string | null>>();
    const probeVersion = (command: string): Promise<string | null> => {
      let result = probes.get(command);
      if (result === undefined) {
        result = versions?.fresh(command) ?? Promise.resolve(null);
        probes.set(command, result);
      }
      return result;
    };
    const providers = await Promise.all(
      Object.values(registry).map(async (entry) => {
        if (versions?.get(entry.runner.command) === null) await probeVersion(entry.runner.command);
        let key: string | null = null;
        if (entry.runner.secret !== undefined) {
          try {
            key = await readSecret(entry.runner.secret);
          } catch {
            throw new HostError('internal', hostText('providerKeyReadFailed'));
          }
        }
        // Состояние входа спрашивается только у аккаунта подписки.
        if (entry.id === 'kimi') kimiAuth?.refreshIfStale(entry.runner.command);
        const signedIn = entry.id === 'kimi' ? kimiAuth?.current() ?? null
          : entry.family === 'grok' || entry.account !== undefined ? auth?.status(entry.id) ?? null : null;
        const readiness = await providerReadiness(entry, {
          keyPresent: key !== null,
          probeVersion,
          signedIn,
        });
        // Исход последней проверки: у своего провайдера — из его службы, у GLM — из `glmCheck`.
        const check =
          entry.runner.secret === undefined
            ? undefined
            : entry.custom !== undefined
              ? customCheck?.current(entry.id, key)
              : glmCheck === undefined
                ? undefined
                : await glmCheck.current(key);
        const custom = customInfo(entry, signedIn, auth);
        // Нечитаемое хранилище не роняет список: токен виден как неподключённый.
        const agentTokenAt = ownCopyKind(entry) === 'subscription' ? await claudeTokenSavedAt().catch(() => null) : undefined;
        // Причина обычной готовности тем же текстом, что у `sessionReady` в host.ts; решение о запуске агента — во втором проходе, с версией строки.
        const agentRunNotReady = readiness.needs !== null || readiness.error !== null
          ? providerReadinessError(entry, readiness) ?? `${entry.label} is not ready`
          : null;
        return {
          agentRunNotReady,
          id: entry.id,
          label: entry.label,
          available: readiness.needs === null && readiness.error === null,
          needs: readiness.needs,
          ...(entry.runner.secret === undefined ? {} : { keyHint: key === null ? null : secretHint(key) }),
          family: entry.family ?? null,
          models: selectableModels(entry),
          effort: supportsEffort(entry),
          argsOverridden: entry.argsOverridden === true,
          ...(check === undefined ? {} : { check }),
          ...(custom === undefined ? {} : { custom }),
          ...(agentTokenAt === undefined ? {} : { agentToken: agentTokenAt === null ? null : { savedAt: agentTokenAt } }),
          ...(supportsNativeSignIn(entry) && auth !== undefined ? { nativeSignIn: { signingIn: auth.signingIn(entry.id) } } : {}),
          ...(entry.id === 'kimi' ? { kimiAuth: { signingIn: auth?.signingIn(entry.id) ?? false } } : {}),
          ...(entry.family === 'grok' ? {
            ...(readiness.error !== null ? {} : { grokAuth: { signingIn: auth?.signingIn(entry.id) ?? false, signedIn, cachedLogin: auth?.grokLoginHint?.() ?? false } }),
            grokVersion: readiness.version,
          } : {}),
          // Hints only, from `qwenAuthHints`: presence and two non-secret strings (spec 2026-11-11, 3.6).
          ...(entry.family === 'qwen' && entry.custom === undefined ? { qwenAuth: await qwenAuthHints() } : {}),
          // A count from `opencode auth list` (spec 2026-11-12, 4.12), asked for an installed 2.x only; the answer never waits for the probe.
          ...(entry.family === 'opencode' && entry.custom === undefined && opencodeAuth !== undefined
            ? { opencodeAuth: readiness.needs === null && readiness.error === null ? await openAuth(opencodeAuth) : null }
            : {}),
        };
      }),
    );
    // Лимиты берутся последними и разом, уже после всех ожиданий: событие `providers.limitsChanged`,
    // пришедшее пока список собирался, окно получило раньше ответа, и ответ не должен вернуть ему
    // старое значение.
    // Допуск общей песочницы один на весь список.
    let sandboxProblem: ReturnType<typeof ownSandbox> | undefined;
    const sandbox = () => sandboxProblem ??= ownSandbox();
    const snapshot = await Promise.all(
      providers.map(async ({ grokVersion, agentRunNotReady, ...item }) => {
        const entry = registry[item.id]!;
        const command = entry.family === 'grok' && providerCompatibilityError(entry) !== null ? '' : entry.runner.command;
        // GLM's fresh probe refreshes the shared command before either family's row reads it.
        const version = grokVersion !== undefined ? grokVersion : versions?.get(command) ?? null;
        // `update` читает только кэш на диске: сеть спрашивает фоновая проверка, а не этот ответ.
        const update = updates === undefined ? undefined : await updates.current(command, version);
        // `cli` — состояние для строки «всегда видно» (спека Qwen, §4.4); тоже только из кэша.
        const cli = (await updates?.status?.(command, version)) ?? undefined;
        // Флаг решает `agentRunReason` по готовности и версии, что у списка уже есть: ничего нового не ждёт. Список читает кэш входа,
        // а `agents.runNow` спрашивает вход заново, поэтому флаг может на миг отставать — окончательный ответ даёт `runNow`.
        const reason = agentRunReason(entry, agentRunNotReady, version);
        const agentModes = await agentModesFor(entry, { ready: async () => agentRunNotReady, version: () => version, sandbox, locale: requestLocale(request) });
        const scheduledProblem = !scheduledSessionAllowed(entry)
          ? hostText('scheduledSessionProvider').in(requestLocale(request))
          : agentRunNotReady ?? (scheduledSessionVersionAllowed(entry, version) ? null
            : hostText('scheduledSessionVersion', {
                provider: entry.label, minimum: scheduledSessionMinVersion(entry),
              }).in(requestLocale(request)));
        return {
          ...item,
          version,
          agentRuns: reason === null,
          ...(reason === null ? {} : { agentRunsReason: reason }),
          agentModes,
          scheduledSession: scheduledProblem === null
            ? { ok: true as const }
            : { ok: false as const, reason: scheduledProblem },
          limits: limits?.get(item.id) ?? null,
          ...(update === undefined ? {} : { update }),
          ...(cli === undefined ? {} : { cli }),
        };
      }),
    );
    // Read host-owned activity after every asynchronous field: an earlier changed event must not be overwritten.
    return {
      providers: snapshot.map((item) => {
        const entry = registry[item.id]!;
        const command = entry.runner.command;
        const installActivity = entry.custom === undefined && item.id === command && Object.hasOwn(CLI_INSTALL_TOOLS, command)
          ? installer?.current?.(command)
          : undefined;
        return { ...item, ...(installActivity === undefined ? {} : { installActivity }) };
      }),
    };
  };
}

/**
 * «Пропустить» найденную версию CLI (спека 2026-11-02). Провайдер выбирает команду реестра: GLM и свои провайдеры
 * делят строку `claude`. Окно узнаёт об изменении событием `providers.changed`.
 */
export function createProvidersSkipUpdate(updates?: Pick<CliUpdates, 'skip'>): Handler<'providers.skipUpdate'> {
  return async ({ provider }, request) => {
    const registry = await loadProviders();
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    if (entry === undefined || updates === undefined || (provider === 'grok' && entry.runner.command !== 'grok')
      || !(await updates.skip(entry.runner.command))) {
      throw new HostError('bad_request', 'Provider has no update to skip');
    }
    request.host.broadcast('providers.changed', { provider });
    return { ok: true };
  };
}

/**
 * Обновить CLI провайдера (спека 2026-11-02, раздел 4). Провайдер выбирает команду реестра: GLM и свои провайдеры
 * делят `claude`. Запись — в журнал хоста (кто, когда, from → to, ok); окно узнаёт о новой версии событием
 * `providers.changed`.
 */
export function createProvidersUpdate(runner?: CliUpdateRunner): Handler<'providers.update'> {
  return async ({ provider }, request) => {
    const registry = await loadProviders();
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    const command = entry?.runner.command as UpdateCommand | undefined;
    if (runner === undefined || command === undefined || !UPDATE_COMMANDS.includes(command) || (provider === 'grok' && command !== 'grok')) {
      throw new HostError('bad_request', 'Provider CLI cannot be updated from Parley');
    }
    let result;
    try {
      result = await runner.run(command, `${request.client.name} (${request.client.id})`);
    } catch {
      throw new HostError('internal', 'Unable to start the provider update');
    }
    if (result.state === 'done') request.host.broadcast('providers.changed', { provider });
    return result;
  };
}

/**
 * Установить CLI провайдера (спека Qwen, §4.2). Провайдер выбирает команду реестра (GLM и свои провайдеры делят
 * `claude`); CLI таблицы, которого ещё нет в реестре, выбирается по своему имени. Из запроса в установку не идёт ничего,
 * кроме этой команды. После установки окно узнаёт о новом CLI событием `providers.changed`.
 */
export function createProvidersInstall(installer?: CliInstaller): Handler<'providers.install'> {
  return async ({ provider }, request) => {
    const registry = await loadProviders();
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    const command = entry?.runner.command ?? provider;
    if (installer === undefined || !Object.hasOwn(CLI_INSTALL_TOOLS, command) || (provider === 'grok' && command !== 'grok')) {
      throw new HostError('bad_request', 'Provider CLI cannot be installed from Parley');
    }
    let result;
    try {
      result = await installer.install(command as CliInstallTool, `${request.client.name} (${request.client.id})`);
    } catch {
      throw new HostError('internal', 'Unable to start the provider install');
    }
    if (result.state === 'done') request.host.broadcast('providers.changed', { provider });
    return result;
  };
}

/** Не чаще одной явной проверки версий на CLI за это время. */
export const CHECK_UPDATES_MIN_INTERVAL_MS = 10_000;

/**
 * «Проверить сейчас» (спека Qwen, §4.4): свежая проба версии CLI и свежий запрос последней версии. Провайдер выбирает
 * команду реестра (GLM и свои провайдеры делят `claude`). Не чаще раза в 10 с на CLI: в пределах окна отдаётся текущее
 * состояние без проверки и без события. После проверки окно узнаёт об изменении событием `providers.changed`.
 */
export function createProvidersCheckUpdates(
  versions?: ProviderVersions,
  updates?: Pick<CliUpdates, 'checkOne' | 'status'>,
  now: () => number = Date.now,
): Handler<'providers.checkUpdates'> {
  const lastCheck = new Map<UpdateCommand, number>();
  return async ({ provider }, request) => {
    const registry = await loadProviders();
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    const command = entry?.runner.command as UpdateCommand | undefined;
    if (updates === undefined || command === undefined || !UPDATE_COMMANDS.includes(command) || (provider === 'grok' && command !== 'grok')) {
      throw new HostError('bad_request', 'Provider CLI cannot be checked from Parley');
    }
    const previous = lastCheck.get(command);
    if (previous !== undefined && now() - previous < CHECK_UPDATES_MIN_INTERVAL_MS) {
      const cli = await updates.status(command, versions?.get(command) ?? null);
      if (cli === null) throw new HostError('internal', 'Unable to read the CLI status');
      return { cli };
    }
    // Метка ставится до ожидания: параллельные вызовы не запускают вторую проверку.
    lastCheck.set(command, now());
    await versions?.ready;
    let installed: string | null;
    try {
      installed = (await versions?.fresh(command, { force: true })) ?? null;
      await updates.checkOne(command, { force: true });
    } catch {
      throw new HostError('internal', 'Unable to check the provider CLI version');
    }
    const cli = await updates.status(command, installed);
    if (cli === null) throw new HostError('internal', 'Unable to read the CLI status');
    request.host.broadcast('providers.changed', { provider });
    return { cli };
  };
}

/** A provider id cannot select an arbitrary field in the secret store. */
async function providerSecret(provider: string): Promise<{ secret: SecretId; entry: ProviderEntry }> {
  const registry = await loadProviders();
  const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
  if (entry?.id !== provider || entry.runner.secret === undefined) {
    throw new HostError('bad_request', hostText('savedKeyUnsupported'));
  }
  return { secret: entry.runner.secret, entry };
}

export function createProvidersSetKey(
  limits?: LimitsService,
  glmCheck?: GlmCheckService,
  customCheck?: CustomCheckService,
): Handler<'providers.setKey'> {
  return async ({ provider, key }, request) => {
    const { secret, entry } = await providerSecret(provider);
    // Ключ своего провайдера пишется в той же очереди, что saveCustom/deleteCustom, и запись проверяется заново
    // внутри неё: параллельное удаление не оставит ключ без провайдера (финальная рецензия).
    const save = async (): Promise<string> => {
      if (entry.custom !== undefined) await providerSecret(provider);
      try {
        return await writeSecret(secret, key);
      } catch (error) {
        if (error instanceof SecretFormatError) throw new HostError('bad_request', error.message);
        throw new HostError('internal', hostText('providerKeySaveFailed'));
      }
    };
    const keyHint = entry.custom !== undefined ? await serialized(save) : await save();
    if (entry.custom !== undefined) customCheck?.forget(entry.id);
    else {
      limits?.invalidateGlm();
      // Сохранённый заново ключ проверяется заново: прежний исход забывается вместе с файлом.
      await glmCheck?.forget();
    }
    request.host.broadcast('providers.changed', { provider });
    return { keyHint };
  };
}

export const providersSetKey = createProvidersSetKey();

export function createProvidersClearKey(
  limits?: LimitsService,
  glmCheck?: GlmCheckService,
  customCheck?: CustomCheckService,
): Handler<'providers.clearKey'> {
  return async ({ provider }, request) => {
    const { secret, entry } = await providerSecret(provider);
    if (entry.custom !== undefined) {
      await serialized(async () => {
        await providerSecret(provider);
        try {
          await clearSecret(secret);
        } catch {
          throw new HostError('internal', hostText('providerKeyClearFailed'));
        }
        // Режим api-key: Claude Code помнит хвост ключа в своей папке; без ключа этой записи быть не должно (К17).
        try {
          await syncApiKeyApproval(entry.id, null);
        } catch {
          throw new HostError('internal', hostText('providerKeyApprovalClearFailed'));
        }
      });
      customCheck?.forget(entry.id);
    } else {
      try {
        await clearSecret(secret);
      } catch {
        throw new HostError('internal', hostText('providerKeyClearFailed'));
      }
      limits?.invalidateGlm();
      // Удалённый ключ уносит и исход своей проверки: отпечаток не должен пережить сам ключ.
      await glmCheck?.forget();
    }
    request.host.broadcast('providers.changed', { provider });
    return { ok: true };
  };
}

export const providersClearKey = createProvidersClearKey();

/**
 * Токен `claude setup-token` для агентов `own` (12.11). Окну возвращается только время подключения; введённое не попадает ни в
 * ответ, ни в ошибку.
 */
export const providersSetAgentToken: Handler<'providers.setAgentToken'> = async ({ provider, token }, request) => {
  let savedAt: string;
  try {
    savedAt = await writeClaudeToken(token);
  } catch (error) {
    if (error instanceof ClaudeTokenError) return { ok: false, problem: error.problem };
    throw new HostError('internal', hostText('agentTokenSaveFailed'));
  }
  request.host.broadcast('providers.changed', { provider });
  return { ok: true, savedAt };
};

/** Удаляет токен у Parley. Сам токен у Anthropic продолжает действовать: отзывает его человек. Начатые запуски идут дальше. */
export const providersClearAgentToken: Handler<'providers.clearAgentToken'> = async ({ provider }, request) => {
  try {
    await clearSecret('claude-token');
  } catch {
    throw new HostError('internal', hostText('agentTokenClearFailed'));
  }
  request.host.broadcast('providers.changed', { provider });
  return { ok: true };
};

/**
 * Явная проверка сохранённого ключа (Check again в карточке GLM и сохранение ключа). Сначала локально —
 * CLI нужной версии и ключ, тем же `providerReadiness`, что у `providers.list`; только готовому
 * провайдеру — тестовое сообщение Z.ai. Не готов — `null` без сети: чего не хватает, окно видит в
 * `providers.list.needs`.
 */
export function createProvidersCheck(
  versions: ProviderVersions | undefined,
  glmCheck: GlmCheckService | undefined,
  customCheck?: CustomCheckService,
): Handler<'providers.check'> {
  return async ({ provider }) => {
    const registry = await loadProviders();
    const entry = Object.hasOwn(registry, provider) ? registry[provider] : undefined;
    const isCustom = entry?.custom !== undefined;
    if (
      entry?.id !== provider ||
      entry.runner.secret === undefined ||
      (isCustom ? customCheck === undefined : entry.runner.secret !== 'zai' || glmCheck === undefined)
    ) {
      throw new HostError('bad_request', hostText('keyCheckUnsupported'));
    }
    let key: string | null;
    try {
      key = await readSecret(entry.runner.secret);
    } catch {
      throw new HostError('internal', hostText('providerKeyReadFailed'));
    }
    await versions?.ready;
    const readiness = await providerReadiness(entry, {
      keyPresent: key !== null,
      probeVersion: (command) => versions?.fresh(command) ?? Promise.resolve(null),
    });
    if (readiness.needs !== null || readiness.error !== null) return { check: null };
    if (isCustom) return { check: await customCheck!.run(entry, key) };
    if (key === null) return { check: null };
    return { check: await glmCheck!.run(key) };
  };
}

/**
 * Ручное обновление лимитов. Заодно (К5) перепроверяется вход аккаунтов подписки — в фоне, ответ его не ждёт: смену
 * состояния окно получит событием `providers.changed`.
 */
export function createProvidersRefreshLimits(
  limits: LimitsService,
  versions?: ProviderVersions,
  auth?: Pick<AuthService, 'refreshAll'>,
): Handler<'providers.refreshLimits'> {
  return async () => {
    void auth?.refreshAll();
    try {
      await Promise.all([
        limits.refresh(true),
        (async () => {
          if (versions === undefined) return;
          await versions.ready;
          const registry = await loadProviders();
          await Promise.all([...new Set(Object.values(registry).map(entry => entry.runner.command))].map(command => versions.fresh(command, { force: true })));
        })(),
      ]);
    } catch (error) {
      throw new HostError('internal', hostText('glmQuotaFailed'), {
        provider: 'glm', reason: error instanceof ZaiQuotaError ? error.reason : 'unavailable',
      });
    }
    return { ok: true };
  };
}

/** The OpenCode sign-in count, or `null`; asks for a fresh one in the background. */
async function openAuth(hint: Pick<OpencodeAuthHint, 'current' | 'refreshIfStale'>): Promise<{ connected: number } | null> {
  hint.refreshIfStale();
  const connected = hint.current();
  return connected === null ? null : { connected };
}
