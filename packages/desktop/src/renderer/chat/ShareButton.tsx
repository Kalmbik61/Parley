/** «Share» in the header of a session tab; hidden when the Host knows no links or the session cannot be shared. */
import { Share2 } from 'lucide-react';
import type { SessionRef } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { useHostSupports } from '../lib/capabilities.js';
import { openShare, useShareable } from '../store/share.js';
import { Button } from '../ui/button.js';

export function ShareButton({ sessionRef }: { sessionRef: SessionRef }): JSX.Element | null {
  const supported = useHostSupports('link.create');
  const shareable = useShareable(sessionRef);
  if (!supported || !shareable) return null;
  return (
    <Button type="button" size="icon-xs" variant="ghost" data-share className="shrink-0" aria-label={S.share.open} title={S.share.open} onClick={() => openShare(sessionRef)}>
      <Share2 className="size-3.5" aria-hidden="true" />
    </Button>
  );
}
