import type { AgentColor, AgentSummary } from '@parley/protocol';

export interface AgentAvatarProps {
  agent: Pick<AgentSummary, 'name' | 'color'>;
  size?: 'md' | 'sm' | 'xs';
}

const COLOR_INDEX: Record<AgentColor, number> = {
  clay: 0,
  olive: 1,
  slate: 2,
  plum: 3,
  ochre: 4,
  teal: 5,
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
      style={{ backgroundColor: `var(--agent-colour-${COLOR_INDEX[agent.color]})` }}
      aria-hidden
    >
      {initials(agent.name)}
    </span>
  );
}
