import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { grokComposer, grokMenu } from './native-screen.js';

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

describe('grokMenu', () => {
  const fingerprint = expect.any(String);

  it('reads the question dialog with the digit of every option', () => {
    expect(grokMenu(frame('question-dialog'))).toEqual({ kind: 'question', question: 'Which color do you prefer?', fingerprint,
      options: [{ key: '1', name: 'Red   Prefer red.' }, { key: '2', name: 'Blue  Prefer blue.' }] });
  });

  it('reads the permission dialog: the command and the keyed rows Parley offers', () => {
    expect(grokMenu(frame('permission-dialog'))).toEqual({ kind: 'permission', body: 'curl -sI https://example.com | head -1', fingerprint,
      options: [{ key: '1', name: 'Always allow: curl -sI' }, { key: '3', name: 'Yes, proceed' },
        { key: '4', name: 'No, reject' }] });
  });

  it('reads the plan review and the folder trust dialog', () => {
    expect(grokMenu(frame('plan-approval'))).toEqual({ kind: 'plan', options: [{ key: 'a', name: 'approve' }], fingerprint });
    expect(grokMenu(frame('folder-trust'))).toEqual({ kind: 'trust', fingerprint,
      options: [{ key: 'y', name: 'Yes, proceed' }, { key: 'n', name: 'No, quit' }] });
  });

  it.each(['idle-before-first-turn', 'idle-after-turn', 'cancelled', 'typed-not-submitted', 'pasted-multiline', 'mode-normal',
    'mode-plan', 'mode-auto-review', 'mode-always-approve'])('sees no menu in %s', name => {
    expect(grokMenu(frame(name))).toBeUndefined();
  });

  const changed = (name: string, from: string | RegExp, to: string) => {
    const view = frame(name).map(line => line.replace(from, to));
    expect(view).not.toEqual(frame(name));
    return view;
  };

  it.each([
    ['the free text row is selected', 'question-dialog', 'z (○)', 'z (●)'],
    ['the free text row holds text', 'question-dialog', 'Type your answer here', 'Green'],
    ['the focus left the question', 'question-dialog', 'Esc:scrollback', 'Tab:prompt'],
    ['the hint of the question is gone', 'question-dialog', 'Enter:submit', ''],
    ['an unknown row stands among the options', 'question-dialog', '2 (○) Blue', 'Blue'],
    ['feedback is typed into the rejection', 'permission-dialog', '(type to add feedback)', 'because'],
    ['there is no plain approval row', 'permission-dialog', 'Yes, proceed', 'Yes, maybe'],
    ['the permission legend is gone', 'permission-dialog', 'Ctrl+c:cancel', ''],
    ['the composer of the plan review holds text', 'plan-approval', 'Build anything', 'a draft      '],
    ['the focus left the plan', 'plan-approval', 'a:approve', 'Enter:send'],
    ['the trust question is another', 'folder-trust', 'Do you trust', 'Did you trust'],
  ])('refuses a menu when %s', (_what, name, from, to) => {
    expect(grokMenu(changed(name, from, to))).toBeUndefined();
  });

  it('refuses a dialog that is not at the bottom of the screen', () => {
    expect(grokMenu([...frame('question-dialog'), 'a', 'b', 'c', 'd'])).toBeUndefined();
    expect(grokMenu([...frame('permission-dialog'), 'a', 'b', 'c', 'd'])).toBeUndefined();
    expect(grokMenu([...frame('plan-approval'), 'a', 'b', 'c', 'd'])).toBeUndefined();
  });

  it('changes the fingerprint with the selection, not with the spinner above the dialog', () => {
    const of = (view: string[]) => grokMenu(view)!.fingerprint;
    expect(of(changed('question-dialog', '1 (○)', '1 (●)'))).not.toBe(of(frame('question-dialog')));
    expect(of(changed('question-dialog', '8.4s', '9.9s'))).toBe(of(frame('question-dialog')));
    expect(of(changed('permission-dialog', '6.1s', '7.0s'))).toBe(of(frame('permission-dialog')));
  });
});
