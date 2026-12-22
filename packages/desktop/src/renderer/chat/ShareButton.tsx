/** «Share» in the header of a session tab; hidden when the Host knows no links or the session cannot be shared. */
import { Share2 } from 'lucide-react';
import type { SessionRef } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { useHostSupports } from '../lib/capabilities.js';
import { canShare, openShare } from '../store/share.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';

export function ShareButton({ sessionRef }: { sessionRef: SessionRef }): JSX.Element | null {
  const supported = useHostSupports('link.create');
  const session = useWorksStore(state => state.entries.find(entry => entry.projectPath === sessionRef.projectPath && entry.map.work.id === sessionRef.workId)
    ?.map.sessions.find(item => item.id === sessionRef.sessionId));
  if (!supported || !canShare(session)) return null;
  return (
    <Button type="button" size="icon-xs" variant="ghost" className="shrink-0" aria-label={S.share.open} title={S.share.open} onClick={() => openShare(sessionRef)}>
      <Share2 className="size-3.5" aria-hidden="true" />
    </Button>
  );
}
