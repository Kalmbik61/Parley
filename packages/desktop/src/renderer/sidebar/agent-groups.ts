import { create } from 'zustand';

interface AgentGroups {
  collapsed: Record<string, boolean>;
  closedShown: Record<string, boolean>;
  showAgents(key: string, shown: boolean): void;
  showClosedAgents(key: string, shown: boolean): void;
}

// Состояние сохраняется при размонтировании карточки виртуальным списком.
export const useAgentGroups = create<AgentGroups>((set) => ({
  collapsed: {},
  closedShown: {},
  showAgents: (key, shown) => set((state) => {
    if ((state.collapsed[key] === true) === !shown) return state;
    return { collapsed: { ...state.collapsed, [key]: !shown } };
  }),
  showClosedAgents: (key, shown) => set((state) => {
    if ((state.closedShown[key] === true) === shown) return state;
    return { closedShown: { ...state.closedShown, [key]: shown } };
  }),
}));
