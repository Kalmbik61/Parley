import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { setAppLocale } from '../../../shared/app-locale.js';
import { S } from '../../../shared/strings.js';
import { GuestModeChoice } from './GuestModeChoice.js';

afterEach(cleanup);

const show = (mode: 'copy' | 'here', trusted: boolean) =>
  render(<GuestModeChoice mode={mode} onMode={vi.fn()} copyReason={null} path="/synthetic/project" trusted={trusted} onTrusted={vi.fn()} />);

const reaches = {
  en: [/files and keys/, /git push/, /cookies/, /MCP accounts/, /other sessions/, /history of your other sessions/, /private preparation/, /without permission prompts/],
  ru: [/файлам? и ключам|файлов и ключей/, /git push/, /куками/, /аккаунтов MCP/, /других сессий/, /истории ваших других сессий/, /приватной подготовки/, /без запросов разрешений/],
};

it.each(['en', 'ru'] as const)('names everything a trusted guest can reach (%s)', locale => {
  setAppLocale(locale);
  show('copy', true);
  const warning = screen.getByText(S.guestAccess.trustedWarning).textContent ?? '';
  for (const part of reaches[locale]) expect(warning).toMatch(part);
  expect(S.guestAccess.privacyTrusted).not.toMatch(locale === 'en' ? /sees shared messages/ : /видит общую переписку/);
});

it.each(['en', 'ru'] as const)('keeps the "changes are not rolled back" note for a trusted guest working here (%s)', locale => {
  setAppLocale(locale);
  show('here', true);
  expect(screen.getByText(S.guestAccess.hereTrustedNote)).toBeTruthy();
  expect(screen.queryByText(S.guestAccess.hereWarning('/synthetic/project'))).toBeNull();
  cleanup();
  show('here', false);
  expect(screen.getByText(S.guestAccess.hereWarning('/synthetic/project'))).toBeTruthy();
  cleanup();
  show('copy', true);
  expect(screen.queryByText(S.guestAccess.hereTrustedNote)).toBeNull();
});
