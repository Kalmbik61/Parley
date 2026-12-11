import type { AgentColor, AgentSummary } from '@parley/protocol';

export interface AgentAvatarProps {
  agent: Pick<AgentSummary, 'name' | 'color'>;
  size?: 'md' | 'sm' | 'xs';
}

/** Имена переменных буквально: проверка ссылок на токены (`tokens.test`) не видит собранных на ходу. */
export const AGENT_COLOR_VARS: Record<AgentColor, string> = {
  clay: 'var(--agent-colour-0)',
  olive: 'var(--agent-colour-1)',
  slate: 'var(--agent-colour-2)',
  plum: 'var(--agent-colour-3)',
  ochre: 'var(--agent-colour-4)',
  teal: 'var(--agent-colour-5)',
};

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  const first = parts[0]!;
  if (parts.length === 1) return first.slice(0, 2).toUpperCase();
  return (first.charAt(0) + parts[1]!.charAt(0)).toUpperCase();
}

export function AgentAvatar({ agent, size = 'md' }: AgentAvatarProps): JSX.Element {
  const sizeClasses = size === 'xs' ? 'size-6 text-[10px]' : size === 'sm' ? 'h-8 w-8 text-xs' : 'h-10 w-10 text-sm';
  return (
    <span
      className={`flex shrink-0 items-center justify-center font-semibold text-white ${size === 'xs' ? 'rounded-md' : 'rounded-xl'} ${sizeClasses}`}
      style={{ backgroundColor: AGENT_COLOR_VARS[agent.color] }}
      aria-hidden
    >
      {initials(agent.name)}
    </span>
  );
}
