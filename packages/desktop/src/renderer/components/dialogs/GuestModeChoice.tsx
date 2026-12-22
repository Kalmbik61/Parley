import { useId } from 'react';
import type { GuestSessionAvailability, GuestSessionChoice } from '@parley/protocol';
import { S } from '../../../shared/strings.js';

export type GuestMode = 'copy' | 'here';

// The default (copy) is sent without `mode`, as before; only "here" is spelled out.
export const withGuestMode = (choice: GuestSessionChoice, mode: GuestMode): GuestSessionChoice => mode === 'here' ? { ...choice, mode } : choice;

// One probe per mode: the copy answer drives the disabled "In a copy" item, the chosen mode drives the status line.
export async function checkGuestModes(
  availability: (choice: GuestSessionChoice) => Promise<GuestSessionAvailability>,
  choice: GuestSessionChoice,
  mode: GuestMode,
): Promise<{ copy: GuestSessionAvailability; selected: GuestSessionAvailability }> {
  const copy = await availability(choice);
  return { copy, selected: mode === 'copy' ? copy : await availability(withGuestMode(choice, 'here')) };
}

export function GuestModeChoice({ mode, onMode, copyReason, path, disabled, trusted, onTrusted }: {
  mode: GuestMode; onMode: (mode: GuestMode) => void; copyReason: string | null; path: string; disabled?: boolean;
  trusted: boolean; onTrusted: (trusted: boolean) => void;
}): JSX.Element {
  const name = useId();
  const trustName = useId();
  const text = S.guestAccess;
  const item = (value: GuestMode, label: string, off: boolean): JSX.Element =>
    <label className="flex items-center gap-2"><input type="radio" name={name} value={value} checked={mode === value} disabled={disabled === true || off} onChange={() => onMode(value)} />{label}</label>;
  return <><fieldset className="flex min-w-0 flex-col gap-1 text-sm">
    <legend className="sr-only">{text.modeLabel}</legend>
    {item('copy', text.modeCopy, copyReason !== null)}
    {copyReason !== null ? <p className="pl-6 text-xs text-muted-foreground">{copyReason}</p> : null}
    {item('here', text.modeHere, false)}
    {mode === 'here' ? <p role="note" className="break-all pl-6 text-xs text-muted-foreground">{trusted ? text.hereTrustedNote : text.hereWarning(path)}</p> : null}
  </fieldset>
  <fieldset className="flex min-w-0 flex-col gap-1 text-sm">
    <legend className="sr-only">{text.trustLabel}</legend>
    {([[false, text.trustSandbox], [true, text.trustTrusted]] as const).map(([value, label]) =>
      <label key={String(value)} className="flex items-center gap-2"><input type="radio" name={trustName} checked={trusted === value} disabled={disabled === true} onChange={() => onTrusted(value)} />{label}</label>)}
    {trusted ? <p role="note" className="pl-6 text-xs text-destructive">{text.trustedWarning}</p> : null}
  </fieldset></>;
}
