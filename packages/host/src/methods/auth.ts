import { hostText } from '../host-text.js';
import type { Handler } from '../context.js';
import { HostError } from '../errors.js';
import { accountEntry, signInEntry, supportsNativeSignIn } from '../providers/auth-service.js';
import type { AuthService } from '../providers/auth-service.js';

/** Вход этого аккаунта не идёт: ввод, размер и отмена принимать некому (`bad_request`, спека подписок 5.5). */
function requireSignIn(auth: AuthService, provider: string): void {
  if (!auth.signingIn(provider)) throw new HostError('bad_request', hostText('noSignIn', { provider }));
}

/**
 * Шесть методов входа в аккаунт подписки (спека подписок 5.5, К14): состояние, вход в своём маленьком PTY, ввод кода
 * из браузера, размер терминала, отмена и выход. Состояние и вход также доступны встроенным CLI; GLM,
 * свой провайдер с адресом и неизвестный id получают `bad_request`. Выход остаётся только у аккаунтов. Ввод, размер и
 * отмена реестр не читают: им нужен идущий вход этого id, иначе `bad_request` (`no sign-in is running for <id>`). Вывод
 * и выход процесса входа окно получает событиями `providers.signInOutput` и `providers.signInExit`, не ответом.
 */
export function createAuthHandlers(auth: AuthService): {
  'providers.authStatus': Handler<'providers.authStatus'>;
  'providers.signIn': Handler<'providers.signIn'>;
  'providers.signInInput': Handler<'providers.signInInput'>;
  'providers.signInResize': Handler<'providers.signInResize'>;
  'providers.cancelSignIn': Handler<'providers.cancelSignIn'>;
  'providers.signOut': Handler<'providers.signOut'>;
} {
  return {
    'providers.authStatus': async ({ provider }) => {
      const entry = await signInEntry(provider);
      const signedIn = await (provider === 'grok' ? auth.refresh(provider, true) : auth.refresh(provider));
      return { signedIn: provider === 'grok' || supportsNativeSignIn(entry) ? auth.status(provider) : signedIn, detail: signedIn ? auth.detail(provider) : null };
    },
    'providers.signIn': async ({ provider, region }) => {
      await signInEntry(provider);
      await auth.signIn(provider, undefined, region);
      return { ok: true };
    },
    // Ввод, размер и отмена не читают реестр: замок службы входа держит только аккаунт (`signingIn`), а await перед
    // `auth.input` пустил бы два быстрых нажатия в разном порядке. Обработчик отрабатывает синхронно, как пришёл запрос.
    'providers.signInInput': async ({ provider, data }) => {
      requireSignIn(auth, provider);
      auth.input(provider, data);
      return { ok: true };
    },
    'providers.signInResize': async ({ provider, cols, rows }) => {
      requireSignIn(auth, provider);
      auth.resize(provider, cols, rows);
      return { ok: true };
    },
    'providers.cancelSignIn': async ({ provider }) => {
      requireSignIn(auth, provider);
      auth.cancel(provider);
      return { ok: true };
    },
    'providers.signOut': async ({ provider }) => {
      await accountEntry(provider);
      await auth.signOut(provider);
      return { ok: true };
    },
  };
}
