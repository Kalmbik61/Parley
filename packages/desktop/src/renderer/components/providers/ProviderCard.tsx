/** Общая карточка провайдера. Полный ключ живёт только в локальном поле этого открытия. */
import { useEffect, useId, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { ProviderCheck, Result } from '@parley/protocol';
import { decodeIpcError } from '../../../shared/ipc-error.js';
import { errorText, providerName, S } from '../../../shared/strings.js';
import { hostMethods } from '../../lib/capabilities.js';
import { cn } from '../../lib/cn.js';
import { useHostStore } from '../../store/host.js';
import { useUiStore } from '../../store/ui.js';
import { Button } from '../../ui/button.js';
import { Input } from '../../ui/input.js';
import { AgentIcon } from '../AgentIcon.js';
import { CheckLine, knownReason, maskedHint, newerCheck } from './check-line.js';
import { accountOf } from './custom-provider-draft.js';
import { GrokSignIn } from './GrokSignIn.js';
import { NativeSignIn } from './NativeSignIn.js';
import { NativeKimiSignIn } from './NativeKimiSignIn.js';
import { ProviderInstall } from './ProviderInstall.js';
import { GLM_KEY_URL, installableId, INSTALL_CONFIRM, PROVIDER_INSTALL } from './provider-install.js';

export interface ProviderCardProps {
  /** Структурный тип позволяет передать снимок стора или список этого открытия диалога. */
  provider: Result<'providers.list'>['providers'][number];
  onReload: () => Promise<void>;
  /** Открывает существующее подтверждение перезапуска хоста. */
  onRestartHost: () => void;
  /** Перед открытием Settings из карточки своего провайдера: родитель закрывает свой слой (поповер). */
  onOpenSettings?: () => void;
  /** Для родителя, который при закрытии оставляет карточку смонтированной. */
  open?: boolean;
}

/** Быстрый ответ не должен погасить спиннер проверки раньше первого заметного кадра. */
const MIN_CHECK_FEEDBACK_MS = 600;

export function ProviderCard({
  provider,
  onReload,
  onRestartHost,
  onOpenSettings,
  open = true,
}: ProviderCardProps): JSX.Element | null {
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  /** Ответ `providers.check` этого открытия: показывается сразу, не дожидаясь перечитанного списка. */
  const [answer, setAnswer] = useState<ProviderCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const generation = useRef(0);
  const inputId = useId();
  const hostStatus = useHostStore((state) => state.status);
  const connections = useHostStore((state) => state.connections);
  const methods = hostMethods(hostStatus);
  const supportsKeys = methods.has('providers.setKey') && methods.has('providers.clearKey');
  const isGlm = provider.id === 'glm';
  const isGrok = provider.id === 'grok';
  // Хост умеет проверить ключ тестовым сообщением; прежний — только перечитать список.
  const verifies = isGlm && methods.has('providers.check');
  const hasKey = provider.keyHint != null;
  const name = providerName(provider.id, provider.label);
  const install =
    provider.id === 'codex'
      ? PROVIDER_INSTALL.codex
      : provider.id === 'claude' || isGlm
        ? PROVIDER_INSTALL.claude
        : null;
  const showInstall =
    install !== null &&
    (isGlm ? provider.needs === 'cli' || provider.version == null : !provider.available && provider.needs !== 'sign-in');
  // Установка из окна (спека 2026-11-11): у GLM своей установки нет — он делит CLI Claude; нужен хост с `providers.install`.
  const installId = isGlm ? null : installableId(provider.id);
  const canInstall = installId !== null && methods.has('providers.install');
  // Qwen Code has no copy-paste command block here: its install is the host's `Install…` (spec 2026-11-11, §4.2).
  const qwenMissing = provider.id === 'qwen' && !provider.available && provider.needs !== 'sign-in';
  // OpenCode: not installed (no version), or a 1.x found (a version, but readiness refuses it): both offer the host's `Install…`.
  const opencodeMissing = provider.id === 'opencode' && !provider.available && provider.version == null;
  // Не запрет, а подсказка: 1.x запускается, но Parley рассчитан на 2.x.
  const opencodeLegacy = provider.id === 'opencode' && /^1\./.test(provider.version ?? '');
  const kimiMissing = provider.id === 'kimi' && !provider.available && provider.needs === 'cli';
  const grokMissing = isGrok && provider.needs === 'cli';
  const missingCli = grokMissing || (showInstall && !isGlm) || qwenMissing || opencodeMissing || opencodeLegacy || kimiMissing;
  const qwenAuth = provider.id === 'qwen' ? (provider.qwenAuth ?? null) : null;
  const opencodeConnected = provider.id === 'opencode' ? (provider.opencodeAuth?.connected ?? null) : null;
  const latest = provider.cli?.latest ?? null;

  useEffect(() => {
    ++generation.current;
    setKey('');
    setBusy(false);
    setChecking(false);
    setAnswer(null);
    setError(null);
    setCopied(false);
    return () => {
      ++generation.current;
    };
  }, [open, provider.id, connections]);

  // Ответ карточки — о ключе, которым проверяли: новый ключ требует своей проверки.
  useEffect(() => {
    setAnswer(null);
  }, [provider.keyHint]);

  const run = async (
    action: string,
    operation: () => Promise<unknown>,
    clearField = false,
    refresh = false,
  ): Promise<boolean> => {
    const current = generation.current;
    setBusy(true);
    setError(null);
    let failedAction = action;
    try {
      await operation();
      if (current !== generation.current) return false;
      if (clearField) setKey('');
      if (refresh) {
        failedAction = S.errors.actions.loadProviders;
        await onReload();
      }
      return current === generation.current;
    } catch (err: unknown) {
      // Только код: текст ошибки может содержать секрет или локальный путь.
      if (current === generation.current)
        setError(errorText(decodeIpcError(err).code, failedAction));
      return false;
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };
  const openGuide = (url: string): void => {
    void run(S.errors.actions.openProviderGuide, () => window.parley.app.openExternal(url));
  };

  /**
   * Check again. У GLM — тестовое сообщение Z.ai сохранённым ключом (`providers.check`), затем перечитанный
   * список; у прочих провайдеров и у прежнего хоста — только перечитанный список, без сети. Спиннер не
   * короче минимального кадра: быстрый отказ не должен промелькнуть незамеченным.
   */
  const runCheck = async (): Promise<void> => {
    if (!verifies) {
      await run(S.errors.actions.loadProviders, async () => {
        if (isGrok && !grokMissing && methods.has('providers.authStatus')) {
          await window.parley.call('providers.authStatus', { provider: provider.id });
        }
        await onReload();
      });
      return;
    }
    const current = generation.current;
    const startedAt = Date.now();
    setChecking(true);
    setError(null);
    try {
      let failure: { error: unknown; action: string } | null = null;
      try {
        const { check } = await window.parley.call('providers.check', { provider: provider.id });
        if (current === generation.current && check !== null) setAnswer(check);
      } catch (err: unknown) {
        failure = { error: err, action: S.errors.actions.checkProviderKey };
      }
      const rest = MIN_CHECK_FEEDBACK_MS - (Date.now() - startedAt);
      if (rest > 0) {
        await new Promise((resolve) => {
          setTimeout(resolve, rest);
        });
      }
      if (current !== generation.current) return;
      try {
        await onReload();
      } catch (err: unknown) {
        failure ??= { error: err, action: S.errors.actions.loadProviders };
      }
      // Только код: текст ошибки может содержать секрет или локальный путь.
      if (current === generation.current && failure !== null)
        setError(errorText(decodeIpcError(failure.error).code, failure.action));
    } finally {
      if (current === generation.current) setChecking(false);
    }
  };

  /** Save (и Check again с набранным ключом): сохранить ключ и сразу проверить его, как по Check again. */
  const saveAndCheck = async (): Promise<void> => {
    const saved = await run(
      S.errors.actions.saveProviderKey,
      () => window.parley.call('providers.setKey', { provider: 'glm', key }),
      true,
      true,
    );
    if (saved && verifies) await runCheck();
  };

  if (!open) return null;
  // Аккаунт подписки (спека подписок 4.2): вход и настройки живут в Settings, карточка показывает состояние, лимиты и
  // ведёт туда. Ветка стоит до остальных своих провайдеров, Claude, Codex и GLM.
  const account = accountOf(provider.custom);
  if (account !== null) {
    const accountFiveHour = provider.limits?.fiveHour?.usedPercent;
    const accountWeek = provider.limits?.week?.usedPercent;
    // CLI нет (спека подписок 10): входить нечем, состояние входа не узнать — карточка называет
    // требование вместо «Checking…» и кнопки Sign in.
    const cliProblem = provider.needs === 'cli' ? S.accounts.needsCli(name) : null;
    const state = account.signingIn
      ? S.accounts.signingIn
      : account.signedIn === true
        ? S.accounts.signedIn
        : account.signedIn === false
          ? S.accounts.notSignedIn
          : S.accounts.checking;
    return (
      <div className="space-y-3 text-sm text-foreground" data-provider-card={provider.id}>
        <div className="flex items-center gap-2">
          <AgentIcon provider={provider.id} size={20} />
          <h3 className="font-heading">{name}</h3>
          {cliProblem === null ? <span className="ml-auto text-xs text-muted-foreground">{state}</span> : null}
        </div>
        {cliProblem === null ? null : (
          <p data-account-needs-cli="" className="break-words text-xs text-muted-foreground">
            {cliProblem}
          </p>
        )}
        {provider.version == null ? null : <p className="font-mono text-xs text-muted-foreground">{provider.version}</p>}
        {provider.available && (accountFiveHour !== undefined || accountWeek !== undefined) ? (
          <p className="text-xs tabular-nums text-muted-foreground">
            {S.statusBar.limitsText(
              accountFiveHour === undefined ? null : Math.floor(accountFiveHour),
              accountWeek === undefined ? null : Math.floor(accountWeek),
            )}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {account.signedIn === true || cliProblem !== null ? null : (
            <Button
              type="button"
              size="sm"
              onClick={() => {
                onOpenSettings?.();
                useUiStore.getState().openSettingsDialog('providers', { provider: provider.id, signIn: true });
              }}
            >
              {S.accounts.signIn}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              onOpenSettings?.();
              useUiStore.getState().openSettingsDialog('providers', { provider: provider.id });
            }}
          >
            {S.customProviders.openInSettings}
          </Button>
        </div>
      </div>
    );
  }
  // Свой провайдер (спека 4.3): ключ и настройки живут в окне Settings, карточка лишь показывает состояние.
  // Ветка стоит до Claude, Codex и GLM.
  if (provider.custom != null) {
    return (
      <div className="space-y-3 text-sm text-foreground" data-provider-card={provider.id}>
        <div className="flex items-center gap-2">
          <AgentIcon provider={provider.id} size={20} />
          <h3 className="font-heading">{name}</h3>
          <span className="ml-auto text-xs text-muted-foreground">
            {provider.available ? S.providerCard.connected : S.providerCard.notConnected}
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            onOpenSettings?.();
            useUiStore.getState().openSettingsDialog('providers', { provider: provider.id });
          }}
        >
          {S.customProviders.openInSettings}
        </Button>
      </div>
    );
  }
  const fiveHour = provider.limits?.fiveHour?.usedPercent;
  const week = provider.limits?.week?.usedPercent;
  // Исход проверки ключа виден только у готового провайдера: без CLI или ключа шапка — Not connected.
  const check = verifies && provider.available ? newerCheck(answer, provider.check ?? null) : null;
  const rejected = !checking && check?.state === 'failed';
  const status = (() => {
    if (verifies && checking) return S.providerCard.checking;
    if (isGrok && provider.available && provider.grokAuth?.signedIn !== true) return S.providerCard.grok.readyCli;
    if (!provider.available) return S.providerCard.notConnected;
    if (provider.nativeSignIn !== undefined) return S.providerCard.nativeLogin.readyCli;
    if (!verifies) return S.providerCard.connected;
    if (check === null) return S.providerCard.notVerified;
    return check.state === 'ok'
      ? S.providerCard.connected
      : S.providerCard.checkLabel[knownReason(check.reason)];
  })();
  return (
    <div className="space-y-3 text-sm text-foreground" data-provider-card={provider.id}>
      <div className="flex items-center gap-2">
        <AgentIcon provider={provider.id} size={20} />
        <h3 className="font-heading">{name}</h3>
        <span className={cn('ml-auto text-xs', rejected ? 'text-destructive' : 'text-muted-foreground')}>
          {status}
        </span>
      </div>
      {provider.version == null ? null : (
        <p className="font-mono text-xs text-muted-foreground">{provider.version}</p>
      )}
      {provider.argsOverridden === true ? (
        // `args` из providers.json заменили встроенные: выбор модели и effort есть, только если в них `{model}`/`{effort}`.
        <div data-testid="provider-args" className="space-y-0.5 text-xs text-muted-foreground">
          <p>{S.providerCard.argsOverridden}</p>
          {(provider.models ?? []).length === 0 ? <p>{S.providerCard.noModelChoice}</p> : null}
          {provider.effort === true ? null : <p>{S.providerCard.noEffortChoice}</p>}
        </div>
      ) : null}
      {isGlm ? (
        <>
          <p>{S.providerCard.glmDescription}</p>
          <p className="font-medium">{S.providerCard.glmPlan}</p>
          <p className="text-xs text-muted-foreground">{S.providerCard.glmCli}</p>
          {!provider.available && provider.needs === null ? (
            <p className="text-xs text-muted-foreground">{S.providerCard.glmUnavailable}</p>
          ) : null}
        </>
      ) : null}
      {grokMissing ? (
        <div className="space-y-1">
          <p className="text-xs text-muted-foreground">{S.providerCard.grok.unsupportedCli}</p>
          {!canInstall ? <code className="block break-all rounded-lg bg-muted p-2 text-xs">{INSTALL_CONFIRM.grok.command}</code> : null}
          <Button type="button" size="xs" variant="link" disabled={busy}
            onClick={() => openGuide('https://docs.x.ai/build/overview')}>
            {S.providerCard.installationGuide}
          </Button>
        </div>
      ) : null}
      {isGrok && provider.grokAuth !== undefined && !grokMissing && methods.has('providers.signIn') ? (
        <GrokSignIn auth={provider.grokAuth} onReload={onReload} />
      ) : null}
      {qwenMissing ? (
        <p data-not-installed className="text-xs text-muted-foreground">
          {S.providerCard.notInstalled}
          {latest === null ? '' : ` · ${S.providerCard.latestVersion(latest)}`}
        </p>
      ) : null}
      {opencodeMissing ? (
        <p data-not-installed className="text-xs text-muted-foreground">
          {S.providerCard.notInstalled}
          {latest === null ? '' : ` · ${S.providerCard.latestVersion(latest)}`}
        </p>
      ) : null}
      {opencodeLegacy ? (
        <p data-opencode-legacy="" className="text-xs text-muted-foreground">{S.providerCard.opencode.legacy(provider.version ?? '')}</p>
      ) : null}
      {canInstall && installId !== null ? (
        // Вне блока с командой: ход и итог остаются на месте, когда CLI найден и блок исчезает.
        <ProviderInstall id={installId} name={name} missing={missingCli} disabled={busy} onReload={onReload} />
      ) : null}
      {showInstall && install !== null ? (
        <div className="space-y-2">
          {canInstall ? (
            <p data-not-installed className="text-xs text-muted-foreground">
              {S.providerCard.notInstalled}
              {latest === null ? '' : ` · ${S.providerCard.latestVersion(latest)}`}
            </p>
          ) : null}
          <code className="block break-all rounded-lg bg-muted p-2 text-xs">{install.command}</code>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => {
                const current = generation.current;
                void run(S.errors.actions.copyInstallCommand, async () => {
                  await navigator.clipboard.writeText(install.command);
                  if (current === generation.current) setCopied(true);
                });
              }}
            >
              {copied ? S.providerCard.copied : canInstall ? S.providerCard.copyCommand : S.providerCard.copy}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="link"
              disabled={busy}
              onClick={() => openGuide(install.docs)}
            >
              {S.providerCard.installationGuide}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">{S.providerCard.path}</p>
        </div>
      ) : null}
      {provider.id === 'qwen' && provider.available ? (
        // Qwen Code signs in inside its terminal (`/auth`): the card shows hints from local files, never a verdict.
        <div data-qwen-auth={qwenAuth?.hint ?? 'unknown'} className="space-y-1">
          {provider.nativeSignIn === undefined || (qwenAuth !== null && qwenAuth.hint !== 'not-detected') ? <>
          <p className="text-xs text-muted-foreground">
            {qwenAuth === null
              ? S.providerCard.qwen.hint['not-detected']
              : qwenAuth.hint === 'configured'
                ? S.providerCard.qwen.hint.configured(qwenAuth.selectedType ?? '')
                : S.providerCard.qwen.hint[qwenAuth.hint]}
          </p>
          <p className="text-xs text-muted-foreground">{S.providerCard.qwen.hintNote}</p>
          </> : null}
          <p data-qwen-model="" className="text-xs text-muted-foreground">{S.providerCard.qwen.model(qwenAuth?.model ?? null)}</p>
          <p className="text-xs text-muted-foreground">{S.providerCard.qwen.modelHelp}</p>
        </div>
      ) : null}
      {provider.id === 'kimi' && !provider.available ? (
        <div className="space-y-1" data-kimi-connection={provider.needs ?? 'unknown'}>
          {provider.needs === 'cli' ? (
            <>
              <p className="text-xs text-muted-foreground">{S.providerCard.kimi.missingCli}</p>
              <Button type="button" size="xs" variant="link" disabled={busy}
                onClick={() => openGuide('https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started#installation')}>
                {S.providerCard.installationGuide}
              </Button>
            </>
          ) : null}
          {provider.needs === 'sign-in' && provider.kimiAuth === undefined ? (
            <p className="text-xs text-muted-foreground">{S.providerCard.kimi.signIn}</p>
          ) : null}
        </div>
      ) : null}
      {provider.id === 'kimi' && provider.kimiAuth !== undefined && provider.needs !== 'cli' ? (
        <NativeKimiSignIn running={provider.kimiAuth.signingIn} onReload={onReload} />
      ) : null}
      {provider.id === 'opencode' && provider.available && (provider.nativeSignIn === undefined || (opencodeConnected !== null && opencodeConnected > 0)) ? (
        // OpenCode signs in inside its own TUI: the card shows how many integrations `opencode auth list` reports, never a verdict.
        <div data-opencode-auth={opencodeConnected === null ? 'unknown' : opencodeConnected > 0 ? 'signed-in' : 'signed-out'} className="space-y-1">
          <p className="text-xs text-muted-foreground">
            {opencodeConnected !== null && opencodeConnected > 0 ? S.providerCard.opencode.hint.connected(opencodeConnected) : S.providerCard.opencode.hint.none}
          </p>
          <p className="text-xs text-muted-foreground">{S.providerCard.opencode.hintNote}</p>
        </div>
      ) : null}
      {provider.nativeSignIn !== undefined && !missingCli && methods.has('providers.signIn') ? (
        <NativeSignIn key={`${provider.id}:${connections}`} provider={provider.id} running={provider.nativeSignIn.signingIn} onReload={onReload} />
      ) : null}
      {!isGlm && install !== null && provider.nativeSignIn === undefined ? (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">{S.providerCard.signIn}</p>
          {provider.available ? (
            <p className="text-xs text-muted-foreground">{S.providerCard.account(install.login)}</p>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="link"
            disabled={busy}
            onClick={() => openGuide(install.loginDocs)}
          >
            {S.providerCard.signInGuide}
          </Button>
        </div>
      ) : null}
      {(!isGlm || provider.limits?.source === 'zai') && provider.available && (fiveHour !== undefined || week !== undefined) ? (
        <p className="text-xs tabular-nums text-muted-foreground">
          {S.statusBar.limitsText(
            fiveHour === undefined ? null : Math.floor(fiveHour),
            week === undefined ? null : Math.floor(week),
          )}
        </p>
      ) : null}
      {isGlm ? (
        <div className="space-y-2">
          {hasKey ? (
            <p className="text-xs text-muted-foreground">
              {S.providerCard.keyHint(maskedHint(provider.keyHint!))}
            </p>
          ) : supportsKeys ? (
            // Без сохранённого ключа шапка говорит лишь Not connected — здесь сказано, чего не хватает.
            <p className="text-xs text-muted-foreground">{S.providerCard.noKey}</p>
          ) : null}
          {verifies ? <CheckLine check={check} checking={checking} /> : null}
          {supportsKeys ? (
            <>
              <label className="block text-xs" htmlFor={inputId}>
                {S.providerCard.keyLabel}
              </label>
              <Input
                id={inputId}
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={key}
                disabled={busy || checking}
                onChange={(event) => setKey(event.target.value)}
              />
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || checking || key.trim() === ''}
                  onClick={() => {
                    void saveAndCheck();
                  }}
                >
                  {hasKey ? S.providerCard.replace : S.providerCard.save}
                </Button>
                {hasKey ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || checking}
                    onClick={() => {
                      void run(
                        S.errors.actions.removeProviderKey,
                        () => window.parley.call('providers.clearKey', { provider: 'glm' }),
                        true,
                        true,
                      );
                    }}
                  >
                    {S.providerCard.remove}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="link"
                  disabled={busy}
                  onClick={() => openGuide(GLM_KEY_URL)}
                >
                  {S.providerCard.getKey}
                </Button>
              </div>
            </>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">{S.providerCard.restartRequired}</p>
              <Button type="button" size="sm" variant="outline" onClick={onRestartHost}>
                {S.providerCard.restartHost}
              </Button>
            </>
          )}
          <p className="text-xs text-muted-foreground">{S.providerCard.glmLogout}</p>
        </div>
      ) : null}
      {error === null ? null : (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-busy={checking}
        disabled={busy || checking || hostStatus.state !== 'connected'}
        onClick={() => {
          // Набранный, но не сохранённый ключ человек и хочет проверить: сначала сохранить, как Save.
          if (isGlm && supportsKeys && key.trim() !== '') void saveAndCheck();
          else void runCheck();
        }}
      >
        {checking ? (
          <>
            <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            {S.providerCard.checking}
          </>
        ) : (
          S.providerCard.checkAgain
        )}
      </Button>
    </div>
  );
}
