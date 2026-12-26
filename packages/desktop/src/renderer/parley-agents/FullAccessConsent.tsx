import { S } from '../../shared/strings.js';
import { Checkbox } from '../ui/checkbox.js';

export function FullAccessConsent({ checked, disabled, onChange }: { checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }): JSX.Element {
  return (
    <label className="flex items-start gap-2 text-xs">
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={value => onChange(value === true)} />
      <span className="min-w-0 break-words">{S.parleyAgents.schedules.form.permissions.session}</span>
    </label>
  );
}
