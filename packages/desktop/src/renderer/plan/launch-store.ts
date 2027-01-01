/**
 * Открытая форма запуска шага и введённое в ней. Панель плана размонтируется при смене вкладки, открытии браузера и
 * крестиком, а человек уходит посмотреть файл и возвращается — поэтому это живёт в памяти окна, как черновики чата.
 */

import { create } from 'zustand';

/** Только тронутое человеком: остальное идёт за предложением агента. `sending` и `error` переживают панель вместе с полями. */
export interface LaunchDraft {
  provider?: string;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  task?: string;
  copy?: boolean;
  sending?: boolean;
  error?: string | null;
}

interface PlanForms {
  /** `startedAt` плана: в новом плане номера шагов значат другое, прежние поля ему не достаются. */
  plan: string;
  open: string | null;
  drafts: Readonly<Record<string /* номер шага */, LaunchDraft>>;
}

export const useLaunchStore = create<{ forms: Readonly<Record<string /* refKey хозяина */, PlanForms>> }>(() => ({ forms: {} }));

export const EMPTY_DRAFT: LaunchDraft = {};

export function formsOf(state: { forms: Readonly<Record<string, PlanForms>> }, session: string, plan: string): PlanForms | undefined {
  const forms = state.forms[session];
  return forms?.plan === plan ? forms : undefined;
}

function put(session: string, forms: PlanForms): void {
  useLaunchStore.setState((state) => ({ forms: { ...state.forms, [session]: forms } }));
}

export function openForm(session: string, plan: string, step: string): void {
  const forms = formsOf(useLaunchStore.getState(), session, plan);
  put(session, { plan, open: step, drafts: forms?.drafts ?? {} });
}

/** Запоздавший ответ запуска не пишет в формы нового плана: правится только то, что открыто для этого. */
export function patchDraft(session: string, plan: string, step: string, patch: LaunchDraft): void {
  const forms = formsOf(useLaunchStore.getState(), session, plan);
  if (forms === undefined) return;
  put(session, { ...forms, drafts: { ...forms.drafts, [step]: { ...forms.drafts[step], ...patch } } });
}

/** «Отмена», Escape и успешный запуск: форма закрыта, введённое стёрто. */
export function closeForm(session: string, plan: string, step: string): void {
  const forms = formsOf(useLaunchStore.getState(), session, plan);
  if (forms === undefined) return;
  const drafts = { ...forms.drafts };
  delete drafts[step];
  put(session, { plan, open: forms.open === step ? null : forms.open, drafts });
}
