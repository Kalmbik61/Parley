import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { grokComposer } from './native-screen.js';

const frame = (name: string) => readFileSync(new URL(`fixtures/screens/${name}.txt`, import.meta.url), 'utf8')
  .split('\n').map(line => line.trimEnd());

describe('grokComposer', () => {
  it.each(['idle-before-first-turn', 'idle-after-turn', 'cancelled', 'mode-normal', 'mode-plan', 'mode-auto-review',
    'mode-always-approve'])('sees an empty composer in %s', name => {
    expect(grokComposer(frame(name))).toEqual({ empty: true });
  });

  // The plan review keeps a composer with a placeholder under its dialog.
  it.each(['typed-not-submitted', 'pasted-multiline', 'plan-approval'])('sees a composer with text in %s', name => {
    expect(grokComposer(frame(name))).toEqual({ empty: false });
  });

  it.each(['question-dialog', 'permission-dialog', 'folder-trust'])('sees no composer in %s', name => {
    expect(grokComposer(frame(name))).toBeUndefined();
  });

  it('refuses a composer under a dialog bar, an old frame in the scrollback and a draft below an empty first line', () => {
    const idle = ['  ╭────╮', '  │ ❯    │', '  ╰────╯', '  Shift+Tab:mode'];
    expect(grokComposer(idle)).toEqual({ empty: true });
    expect(grokComposer(['  ┃  Which color?', ...idle])).toBeUndefined();
    expect(grokComposer([...idle, 'a', 'b', 'c', 'd'])).toBeUndefined();
    expect(grokComposer(['  ╭────╮', '  │ ❯    │', '  │   second │', '  ╰────╯'])).toEqual({ empty: false });
    expect(grokComposer([])).toBeUndefined();
  });
});
