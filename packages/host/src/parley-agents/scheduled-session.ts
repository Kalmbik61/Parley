import {
  isTrusted, probeCliVersion, scheduledClaudeConfigAllowed, scheduledClaudeProjectTrusted, scheduledCodexConfigArgs,
  scheduledSessionAllowed,
  scheduledSessionMinVersion, scheduledSessionVersionAllowed, type ProviderEntry,
} from '@parley/core';
import { hostText, type HostText } from '../host-text.js';

export async function scheduledSessionProblem(
  entry: ProviderEntry,
  projectPath: string,
  probeVersion: (command: string) => Promise<string | null> = probeCliVersion,
): Promise<HostText | null> {
  if (!scheduledSessionAllowed(entry)) return hostText('scheduledSessionProvider');
  if (entry.id === 'codex') {
    if (!(await isTrusted(projectPath))) return hostText('scheduledSessionTrust');
  } else {
    if (!(await scheduledClaudeConfigAllowed())) return hostText('scheduledSessionClaudeConfig');
    if (!(await scheduledClaudeProjectTrusted(entry, projectPath))) return hostText('scheduledSessionClaudeTrust');
  }
  const version = await probeVersion(entry.runner.command);
  if (!scheduledSessionVersionAllowed(entry, version)) {
    return hostText('scheduledSessionVersion', { provider: entry.label, minimum: scheduledSessionMinVersion(entry) });
  }
  if (entry.id === 'codex') {
    try { await scheduledCodexConfigArgs(projectPath); }
    catch { return hostText('scheduledSessionConfig'); }
  }
  return null;
}
