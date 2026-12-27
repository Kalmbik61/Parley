/**
 * Черновик формы агента и его проверка до отправки на хост. Пределы — копия `parley-agents/file.ts` в core
 * (подпуть core под файл агентов не выведен, а полный `@parley/core` в окно не тянут): совпадение с core
 * закреплено тестом `agent-draft.test.ts`, который кормит ядро граничными значениями.
 */
import type { AgentColor, AgentMode, AgentRole } from '@parley/protocol';
import { recipeFileStem } from '../../shared/recipe-save.js';

export interface AgentDraft { stem: string; name: string; description: string; tools: string[]; instructions: string }

/** Начальное содержимое для нового агента: дубликат, пример или пустой черновик. */
export interface AgentInitialDraft extends Omit<AgentDraft, 'stem'> {
  stem?: string | undefined;
  mode?: AgentMode | undefined;
  color?: AgentColor | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  role?: AgentRole | undefined;
}

export const AGENT_NAME_MAX = 80;
export const AGENT_DESCRIPTION_MAX = 300;
export const AGENT_INSTRUCTIONS_MAX_BYTES = 30 * 1024;
export const AGENT_STEM = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Ключ строки с причиной в `S.parleyAgents.form.problems`. */
export type AgentProblem =
  | 'nameRequired' | 'nameTooLong' | 'nameInvalid' | 'stemInvalid'
  | 'descriptionTooLong' | 'descriptionInvalid'
  | 'instructionsRequired' | 'instructionsTooLong';

/** Управляющие символы, разделители строк Unicode и знаки направления (U+202A–202E, U+2066–2069): как в core, имя и описание — одна строка. */
const hasControl = (value: string): boolean => [...value].some((char) => {
  const code = char.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
    || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
});

/** Имя файла по имени агента: `Code Reviewer!` → `code-reviewer`; пусто, если не из чего. */
export function agentStem(name: string): string {
  return recipeFileStem(name);
}

/** Первая причина, по которой хост отвергнет черновик, или `null`. Имя и описание проверяются без крайних пробелов. */
export function draftProblem(draft: AgentInitialDraft): AgentProblem | null {
  const name = draft.name.trim();
  if (name === '') return 'nameRequired';
  if (name.length > AGENT_NAME_MAX) return 'nameTooLong';
  if (hasControl(name)) return 'nameInvalid';
  if (draft.stem !== undefined && !AGENT_STEM.test(draft.stem)) return 'stemInvalid';
  const description = draft.description.trim();
  if (description.length > AGENT_DESCRIPTION_MAX) return 'descriptionTooLong';
  if (hasControl(description)) return 'descriptionInvalid';
  if (draft.instructions.trim() === '') return 'instructionsRequired';
  if (new TextEncoder().encode(draft.instructions).length > AGENT_INSTRUCTIONS_MAX_BYTES) return 'instructionsTooLong';
  return null;
}
