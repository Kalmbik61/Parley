/** Derive a filesystem stem from an agent name. */

const CYRILLIC: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'zh', з: 'z', и: 'i',
  й: 'j', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'x', ц: 'cz', ч: 'ch', ш: 'sh', щ: 'shh', ъ: '', ы: 'y', ь: '',
  э: 'e', ю: 'yu', я: 'ya',
};

const STEM_MAX = 64;
const SUFFIX_MIN = 2;
const SUFFIX_MAX = 99;

export class AgentStemExhaustedError extends Error {
  constructor(public readonly base: string) {
    super(`Could not find a free stem for "${base}"`);
    this.name = 'AgentStemExhaustedError';
  }
}

export const agentStemExhausted = AgentStemExhaustedError;

function transliterate(char: string): string {
  const lower = char.toLowerCase();
  if (CYRILLIC[lower] !== undefined) return CYRILLIC[lower];
  if (/[a-z0-9]/.test(lower)) return lower;
  return '-';
}

function normalizeBase(name: string): string {
  let result = '';
  for (const char of name) {
    result += transliterate(char);
  }
  result = result.replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (result === '') return 'agent';
  if (result.length > STEM_MAX) {
    result = result.slice(0, STEM_MAX).replace(/-+$/g, '');
    if (result === '') return 'agent';
  }
  return result;
}

/** Convert an agent name to a free filesystem stem. */
export function agentStemFromName(name: string, taken: Set<string>): string {
  const base = normalizeBase(name);
  if (!taken.has(base)) return base;
  for (let n = SUFFIX_MIN; n <= SUFFIX_MAX; n += 1) {
    const suffix = `-${n}`;
    const maxBase = STEM_MAX - suffix.length;
    const candidateBase = base.slice(0, maxBase).replace(/-+$/g, '') || 'agent';
    const candidate = candidateBase + suffix;
    if (!taken.has(candidate)) return candidate;
  }
  throw new AgentStemExhaustedError(base);
}
