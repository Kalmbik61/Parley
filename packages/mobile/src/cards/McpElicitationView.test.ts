import type { ReactElement, ReactNode } from 'react';
import type { McpElicitationCard } from '@parley/protocol';
import { beforeEach, expect, it, vi } from 'vitest';
import { McpElicitationView } from './McpElicitationView';

const memory = vi.hoisted(() => ({ state: undefined as unknown }));
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initialize: () => unknown) => {
    memory.state ??= initialize();
    return [memory.state, (change: (previous: unknown) => unknown) => { memory.state = change(memory.state); }];
  },
}));
vi.mock('react-native', () => ({ Text: 'Text', TextInput: 'TextInput', View: 'View', StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock('../theme', () => ({ useColors: () => ({}), spacing: { s: 8 }, typography: {} }));
vi.mock('../ui/Button', () => ({ Button: 'Button' }));

const form: McpElicitationCard = {
  kind: 'mcp-elicitation', id: 'mcp-elicitation-fixture', state: 'pending', at: '2026-12-04T10:00:00Z',
  projectPath: '/tmp/p', ref: { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-03' },
  server: 'fixture', message: 'Choose values', mode: 'form',
  fields: [
    { name: 'Text', type: 'string', required: true },
    { name: 'Amount', type: 'number', required: true },
    { name: 'Count', type: 'integer', required: true },
    { name: 'Answer', type: 'boolean', required: true },
    { name: 'Color', type: 'enum', options: [{ value: 'g', label: 'Green' }], required: true },
  ],
};

interface NodeProps {
  children?: ReactNode;
  title?: string;
  accessibilityLabel?: string;
  disabled?: boolean;
  onChangeText?: (value: string) => void;
  onPress?: () => void;
}
function nodes(node: ReactNode): ReactElement<NodeProps>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (node === null || typeof node !== 'object' || !('props' in node)) return [];
  const child = node as ReactElement<NodeProps>;
  return [child, ...nodes(child.props.children)];
}
const decide = vi.fn();
function controls(card = form) {
  const rendered = nodes(McpElicitationView({ card, canAct: true, busy: false, onDecide: decide }));
  return {
    text: (label: string, value: string) => rendered.find(el => el.type === 'TextInput' && el.props.accessibilityLabel === label)!.props.onChangeText!(value),
    button: (title: string) => rendered.find(el => el.type === 'Button' && el.props.title === title)!.props,
  };
}

beforeEach(() => { memory.state = undefined; decide.mockClear(); });

it('не отправляет пустую форму и передаёт типизированные поля', () => {
  expect(controls().button('Submit').disabled).toBe(true);
  controls().text('Text', 'fixture');
  controls().text('Amount', '2.5');
  controls().text('Count', '1.5');
  controls().button('No').onPress!();
  controls().button('Green').onPress!();
  expect(controls().button('Submit').disabled).toBe(true);
  controls().text('Count', '0');
  const accept = controls().button('Submit');
  expect(accept.disabled).toBe(false);
  accept.onPress!();
  expect(decide).toHaveBeenCalledWith('allow', { Text: 'fixture', Amount: 2.5, Count: 0, Answer: false, Color: 'g' });
});

it.each([['Decline', 'deny'], ['Cancel', 'cancel']])('отправляет %s без значений', (title, decision) => {
  controls().button(title).onPress!();
  expect(decide).toHaveBeenCalledWith(decision);
});
