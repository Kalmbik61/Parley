import { useEffect, useState } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { providerName, S } from '../../shared/strings.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';
import { SEGMENT_BUTTON } from './segment.js';

/** Installation belongs to the host; this segment and Settings read the same snapshot. */
export function InstallActivitySegment(): JSX.Element | null {
  const providers = useProvidersStore((state) => state.providers);
  const [open, setOpen] = useState(false);
  const [visibleIds, setVisibleIds] = useState<string[]>([]);
  const active = providers.filter((provider) => {
    const phase = provider.installActivity?.phase;
    return phase !== undefined && phase !== 'succeeded' && phase !== 'failed';
  });
  useEffect(() => {
    if (!open) return;
    setVisibleIds((ids) => {
      const added = providers.filter((provider) => provider.installActivity !== undefined &&
        provider.installActivity.phase !== 'succeeded' && provider.installActivity.phase !== 'failed' && !ids.includes(provider.id));
      return added.length === 0 ? ids : [...ids, ...added.map((provider) => provider.id)];
    });
  }, [open, providers]);
  const installations = open
    ? providers.filter((provider) => provider.installActivity !== undefined &&
      (visibleIds.includes(provider.id) || active.some((entry) => entry.id === provider.id)))
    : active;
  if (!open && active.length === 0) return null;
  const running = active.length > 0;
  return (
    <Popover open={open} onOpenChange={(next) => {
      if (next) setVisibleIds(active.map((provider) => provider.id));
      setOpen(next);
    }}>
      <PopoverTrigger asChild>
        <button type="button" data-install-activity aria-label={S.statusBar.installations}
          className={`${SEGMENT_BUTTON} inline-flex items-center gap-1.5`}>
          {running ? <Loader2 aria-hidden size={14} className="animate-spin motion-reduce:animate-none" /> : <Download aria-hidden size={14} />}
          {S.statusBar.installCount(active.length)}
        </button>
      </PopoverTrigger>
      <PopoverContent aria-label={S.statusBar.installations} side="top" align="start"
        className="max-h-[calc(100vh-48px)] w-72 max-w-[calc(100vw-24px)] space-y-1 overflow-auto p-2">
        {installations.map((provider) => (
          <button key={provider.id} type="button" data-install-provider={provider.id}
            className="flex w-full items-center justify-between gap-3 rounded-lg px-2 py-2 text-left text-xs hover:bg-foreground/8 focus-visible:outline focus-visible:outline-2"
            onClick={() => {
              setOpen(false);
              useUiStore.getState().openSettingsDialog('providers', { provider: provider.id });
            }}>
            <span>{providerName(provider.id, provider.label)}</span>
            <span role="status" className="text-muted-foreground">{S.statusBar.installPhases[provider.installActivity!.phase]}</span>
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
