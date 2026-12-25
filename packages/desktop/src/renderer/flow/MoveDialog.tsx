/** Вопрос перед переносом: что произойдёт, и замечание, когда результат возвращают. Отказ ничего не меняет. */
import { useState } from 'react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { Textarea } from '../ui/textarea.js';
import type { MoveQuestion } from './task-actions.js';

export function MoveDialog({ question, onAnswer }: { question: MoveQuestion; onAnswer(answer: { note: string; alternative?: boolean } | null): void }): JSX.Element {
  const [note, setNote] = useState('');
  return (
    <Dialog open onOpenChange={open => { if (!open) onAnswer(null); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{question.title}</DialogTitle>
          <DialogDescription>{question.text}</DialogDescription>
        </DialogHeader>
        {question.note && (
          <Textarea autoFocus value={note} aria-label={S.board.returnNote} placeholder={S.board.returnNote} onChange={event => setNote(event.target.value)} />
        )}
        <DialogFooter>
          <Button type="button" variant="secondary" data-move="cancel" onClick={() => onAnswer(null)}>{S.board.cancel}</Button>
          {question.alternative !== undefined && (
            <Button type="button" variant="secondary" data-move="alternative" onClick={() => onAnswer({ note: note.trim(), alternative: true })}>{question.alternative}</Button>
          )}
          <Button type="button" data-move="confirm" disabled={question.note && note.trim() === ''} onClick={() => onAnswer({ note: note.trim() })}>
            {question.confirm ?? S.flow.confirmMove}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
