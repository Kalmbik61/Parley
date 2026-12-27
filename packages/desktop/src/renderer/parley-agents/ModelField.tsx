/**
 * Модель запуска: список вендора — подсказка, можно ввести свой id. Пусто — модель агента на его провайдере («As agent»),
 * иначе по умолчанию провайдера. Провайдер без выбора модели об этом говорит, а введённое остаётся.
 */
import { useId } from 'react';
import type { Result } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { Input } from '../ui/input.js';

type ProviderRow = Result<'providers.list'>['providers'][number];

export interface ModelFieldProps {
  value: string | null;
  provider: ProviderRow | undefined;
  /** Агент, чья модель наследуется; `null` — наследовать нечего (сама форма агента). */
  agent?: { provider?: string | undefined; model?: string | undefined } | null | undefined;
  disabled?: boolean;
  onChange(value: string | null): void;
}

export function ModelField({ value, provider, agent, disabled, onChange }: ModelFieldProps): JSX.Element | null {
  const F = S.parleyAgents.runs.form;
  const uid = useId();
  if (provider === undefined) return null;
  const models = provider.models ?? [];
  const takes = provider.takesModel ?? provider.models != null;
  // Провайдер без модели и нечего сохранять — поля нет.
  if (!takes && value === null && agent?.model === undefined) return null;
  const inherited = agent?.provider === provider.id ? agent.model : undefined;
  const placeholder = inherited === undefined ? F.modelDefault : F.modelAsAgent(models.find(item => item.id === inherited)?.label ?? inherited);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={uid} className="text-xs text-muted-foreground">{F.model}</label>
      <Input id={uid} list={`${uid}-list`} value={value ?? ''} placeholder={placeholder} disabled={disabled} spellCheck={false} autoComplete="off"
        onChange={(event) => onChange(event.target.value.trim() || null)} />
      <datalist id={`${uid}-list`}>
        {models.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </datalist>
      {!takes && <p className="text-xs text-muted-foreground" data-model-unsupported="">{F.modelUnsupported}</p>}
    </div>
  );
}
