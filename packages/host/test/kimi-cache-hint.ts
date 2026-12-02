// Layout from the installed stock Kimi Code 2.8.1 CacheHintDialogComponent.
export const cacheChoices = ['Compact and continue', 'Start a new session', 'Continue as-is', "Don't ask me again"];
export const cacheDescriptions = [
  'one-time compact cost · cheapest way to keep this topic',
  'zero context cost · best for a new task',
  'full history kept · highest cost per turn',
];
export const cacheTitle = 'This session has been idle for 2h 3m and is ~12.5k tokens.';
export const cacheCost = 'Cache expired — the next message re-sends the entire history at full price.';

export function cacheScreen(selected = 0, title = cacheTitle): string[] {
  return [
    '─'.repeat(120), ` ${title}`, ' ↑↓ navigate · Enter select · Esc cancel', '', ` ${cacheCost}`,
    ...cacheChoices.map((label, i) => `  ${selected === i ? '❯' : ' '} ${label}` +
      (cacheDescriptions[i] ? ' '.repeat(24 - label.length) + cacheDescriptions[i] : '')),
    '', '─'.repeat(120),
  ];
}

export function cacheViewport(selected = 0, title = cacheTitle): string[] {
  return [' ● Earlier reply', '', ...cacheScreen(selected, title),
    ' Always Ask  kimi thinking  /tmp/project', ' context: 5% (12.5k/256k)'];
}
