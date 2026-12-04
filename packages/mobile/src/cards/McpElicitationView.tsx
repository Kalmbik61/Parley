import * as React from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import type { ConsentDecision, McpElicitationCard } from '@parley/protocol';
import { mcpElicitationDefaults, mcpElicitationFormValues, MCP_ELICITATION_MAX_TEXT, type McpElicitationValues } from '@parley/protocol/mcp-elicitation';
import { typography, useColors } from '../theme';
import { Button } from '../ui/Button';

export function McpElicitationView({ card, canAct, busy, message, onDecide }: {
  card: McpElicitationCard;
  canAct: boolean;
  busy: boolean;
  message?: string | null;
  onDecide(decision: ConsentDecision, values?: McpElicitationValues): void;
}) {
  const c = useColors();
  const [draft, setDraft] = React.useState(() => card.mode === 'form' ? mcpElicitationDefaults(card.fields) : {});
  const values = card.mode === 'form' ? mcpElicitationFormValues(card.fields, draft) : undefined;
  return (
    <View style={[styles.card, { backgroundColor: c.surface }]}>
      <Text style={[typography.headline, { color: c.label }]}>{card.mode === 'form' ? 'MCP server requests input' : 'MCP server requests a browser visit'}</Text>
      <Text style={[typography.footnote, { color: c.label2 }]}>{card.server} · Session {card.ref.sessionId}</Text>
      <Text style={[typography.subheadline, { color: c.label }]}>{card.message}</Text>
      {card.mode === 'url' ? (
        <Text selectable style={[typography.footnote, { color: c.label }]}>{card.url}</Text>
      ) : null}
      {canAct && card.mode === 'form' ? card.fields.map(field => {
        const label = field.title || field.name;
        const value = Object.hasOwn(draft, field.name) ? draft[field.name] : undefined;
        const change = (next: string | boolean | undefined): void => setDraft(previous => {
          const result = { ...previous };
          if (next === undefined) delete result[field.name];
          else result[field.name] = next;
          return result;
        });
        const choices = field.type === 'boolean'
          ? [{ value: true, label: 'Yes' }, { value: false, label: 'No' }]
          : field.type === 'enum' ? field.options : null;
        return (
          <View key={field.name} style={styles.group}>
            <Text style={[typography.footnote, { color: c.label }]}>{label}{field.required ? ' *' : ''}</Text>
            {field.description ? <Text style={[typography.footnote, { color: c.label2 }]}>{field.description}</Text> : null}
            {choices === null ? (
              <TextInput
                accessibilityLabel={label}
                autoCapitalize="none" autoCorrect={false} autoComplete="off"
                editable={!busy} maxLength={MCP_ELICITATION_MAX_TEXT}
                style={[styles.input, typography.subheadline, { backgroundColor: c.surface2, color: c.label }]}
                value={value === undefined ? '' : String(value)}
                onChangeText={next => change(next === '' && !field.required ? undefined : next)}
              />
            ) : (
              <View style={styles.buttons}>
                {choices.map(choice => (
                  <Button key={String(choice.value)} title={choice.label} disabled={busy}
                    variant={choice.value === value ? 'prominent' : 'bordered'} onPress={() => change(choice.value)} />
                ))}
                {!field.required && value !== undefined
                  ? <Button title="Clear" disabled={busy} onPress={() => change(undefined)} /> : null}
              </View>
            )}
          </View>
        );
      }) : null}
      {canAct ? (
        <View style={styles.buttons}>
          <Button title="Cancel" disabled={busy} onPress={() => onDecide('cancel')} />
          <Button title="Decline" disabled={busy} onPress={() => onDecide('deny')} />
          <Button title={card.mode === 'url' ? 'Open on host' : 'Submit'} variant="prominent" disabled={busy || values === null}
            onPress={() => { if (!busy && values !== null) onDecide('allow', values); }} />
        </View>
      ) : null}
      {message ? (
        <Text accessibilityLiveRegion="polite" style={[typography.footnote, { color: c.label2 }]}>{message}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 14, padding: 12, gap: 10 },
  group: { gap: 4 },
  input: { borderRadius: 8, minHeight: 44, paddingHorizontal: 10, paddingVertical: 6 },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
});
