/** Вопрос перед переносом: что произойдёт, и замечание, когда результат возвращают. Отказ ничего не меняет. */
import { useState } from 'react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Textarea } from '../ui/textarea.js';
import type { MoveAnswer, MoveQuestion } from './task-actions.js';

export function MoveDialog({ question, onAnswer }: { question: MoveQuestion; onAnswer(answer: MoveAnswer | null): void }): JSX.Element {
  const [note, setNote] = useState('');
  const [option, setOption] = useState(0);
  const label = question.hint ?? S.board.returnNote;
  const chosen = question.options?.length ? { option } : {};
  return (
    <Dialog open onOpenChange={open => { if (!open) onAnswer(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{question.title}</DialogTitle>
          <DialogDescription>{question.text}</DialogDescription>
        </DialogHeader>
        {question.options !== undefined && question.options.length > 0 && (
          <div role="radiogroup" aria-label={question.text} className="flex max-h-[40vh] min-w-0 flex-col gap-2 overflow-y-auto">
            {question.options.map((item, at) => (
              <label key={at} className="flex min-w-0 items-start gap-2 text-sm">
                <input type="radio" name="move-option" className="mt-1" checked={option === at} onChange={() => setOption(at)} />
                <span className="min-w-0 [overflow-wrap:anywhere]"><span className="font-medium">{item.title}</span><span className="block text-xs text-muted-foreground">{item.text}</span></span>
              </label>
            ))}
          </div>
        )}
        {(question.note || question.hint !== undefined) && (
          <Textarea autoFocus={question.note} value={note} aria-label={label} placeholder={label} onChange={event => setNote(event.target.value)} />
        )}
        <DialogFooter>
          <Button type="button" variant="secondary" data-move="cancel" onClick={() => onAnswer(null)}>{S.board.cancel}</Button>
          {question.alternative !== undefined && (
            <Button type="button" variant="secondary" data-move="alternative" onClick={() => onAnswer({ note: note.trim(), alternative: true })}>{question.alternative}</Button>
          )}
          <Button type="button" data-move="confirm" disabled={question.note && note.trim() === ''} onClick={() => onAnswer({ note: note.trim(), ...chosen })}>
            {question.confirm ?? S.flow.confirmMove}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
