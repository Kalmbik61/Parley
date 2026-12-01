/**
 * Пара текстов файла → хунки ленты (`FeedPatchHunk`): построчный unified diff с тремя строками контекста.
 * Считается в окне, поэтому только `./types.js` и без встроенных модулей Node.
 *
 * Сторона длиннее 256 КиБ в UTF-8 не сравнивается. Сумма `lines` не больше `FEED_PATCH_LINES`:
 * хвост срезается (`truncated`), пустой хунк не остаётся. Новый файл — `oldStart: 0`, `oldLines: 0`.
 */

import { FEED_PATCH_LINES, type FeedPatchHunk } from './types.js';

const PATCH_BYTES = 256 * 1024;
/** Сколько строк контекста у хунка; разрыв длиннее удвоенного — два хунка, как у unified diff. */
const CONTEXT = 3;
/**
 * Майерс на середине длиннее этого (или с дистанцией правок больше `MYERS_D`) заменяется целиком:
 * O(ND) и след диагоналей на сотнях тысяч строк вешают окно. Замена середины — корректный дифф, не кратчайший.
 */
const MYERS_SIDE = 2_000;
const MYERS_D = 1_500;

const utf8 = new TextEncoder();

interface Opcode {
  kind: 'equal' | 'delete' | 'insert';
  i1: number;
  i2: number;
  j1: number;
  j2: number;
}

/** UTF-8 длиннее предела. `length` больше предела — уже точно: кодовая единица не короче байта. */
function exceeds(text: string): boolean {
  if (text.length > PATCH_BYTES) return true;
  return utf8.encode(text).byteLength > PATCH_BYTES;
}

/** Хвостовой `\n` не даёт лишней пустой строки. */
function linesOf(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function sharesAny(a: readonly string[], b: readonly string[]): boolean {
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  const seen = new Set(small);
  for (const line of large) if (seen.has(line)) return true;
  return false;
}

function replaceAll(aLength: number, bLength: number): Opcode[] {
  const ops: Opcode[] = [];
  if (aLength > 0) ops.push({ kind: 'delete', i1: 0, i2: aLength, j1: 0, j2: 0 });
  if (bLength > 0) ops.push({ kind: 'insert', i1: aLength, i2: aLength, j1: 0, j2: bLength });
  return ops;
}

interface Edit {
  kind: 'equal' | 'delete' | 'insert';
  i: number;
  j: number;
}

function groupEdits(edits: readonly Edit[]): Opcode[] {
  const ops: Opcode[] = [];
  for (const edit of edits) {
    const prev = ops[ops.length - 1];
    if (edit.kind === 'equal' && prev?.kind === 'equal' && prev.i2 === edit.i && prev.j2 === edit.j) {
      prev.i2 = edit.i + 1;
      prev.j2 = edit.j + 1;
    } else if (edit.kind === 'delete' && prev?.kind === 'delete' && prev.i2 === edit.i && prev.j1 === edit.j) {
      prev.i2 = edit.i + 1;
    } else if (edit.kind === 'insert' && prev?.kind === 'insert' && prev.i2 === edit.i && prev.j2 === edit.j) {
      prev.j2 = edit.j + 1;
    } else if (edit.kind === 'equal') {
      ops.push({ kind: 'equal', i1: edit.i, i2: edit.i + 1, j1: edit.j, j2: edit.j + 1 });
    } else if (edit.kind === 'delete') {
      ops.push({ kind: 'delete', i1: edit.i, i2: edit.i + 1, j1: edit.j, j2: edit.j });
    } else {
      ops.push({ kind: 'insert', i1: edit.i, i2: edit.i, j1: edit.j, j2: edit.j + 1 });
    }
  }
  return ops;
}

/** `null` — дистанция правок упёрлась в предел, вызывающий берёт замену середины. */
function myersOpcodes(a: readonly string[], b: readonly string[]): Opcode[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];
  const at = (row: Int32Array, index: number): number => row[index] ?? 0;

  for (let d = 0; d <= max; d++) {
    if (d > MYERS_D) return null;
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && at(v, offset + k - 1) < at(v, offset + k + 1));
      let x = down ? at(v, offset + k + 1) : at(v, offset + k - 1) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        const edits: Edit[] = [];
        let cx = n;
        let cy = m;
        for (let depth = trace.length - 1; depth >= 0; depth--) {
          const row = trace[depth]!;
          const diag = cx - cy;
          const prevK = diag === -depth || (diag !== depth && at(row, offset + diag - 1) < at(row, offset + diag + 1))
            ? diag + 1
            : diag - 1;
          const prevX = at(row, offset + prevK);
          const prevY = prevX - prevK;
          while (cx > prevX && cy > prevY) {
            cx -= 1;
            cy -= 1;
            edits.push({ kind: 'equal', i: cx, j: cy });
          }
          if (depth > 0) {
            if (cx === prevX) {
              cy -= 1;
              edits.push({ kind: 'insert', i: cx, j: cy });
            } else {
              cx -= 1;
              edits.push({ kind: 'delete', i: cx, j: cy });
            }
          }
        }
        edits.reverse();
        return groupEdits(edits);
      }
    }
  }
  return null;
}

function shift(op: Opcode, by: number): Opcode {
  return { kind: op.kind, i1: op.i1 + by, i2: op.i2 + by, j1: op.j1 + by, j2: op.j2 + by };
}

function diffOpcodes(a: readonly string[], b: readonly string[]): Opcode[] {
  let prefix = 0;
  const shared = Math.min(a.length, b.length);
  while (prefix < shared && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < shared - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const ops: Opcode[] = [];
  if (prefix > 0) ops.push({ kind: 'equal', i1: 0, i2: prefix, j1: 0, j2: prefix });
  const aCount = a.length - suffix - prefix;
  const bCount = b.length - suffix - prefix;
  if (aCount > 0 || bCount > 0) {
    let mid: Opcode[];
    if (aCount > MYERS_SIDE || bCount > MYERS_SIDE) {
      mid = replaceAll(aCount, bCount);
    } else {
      const aMid = a.slice(prefix, a.length - suffix);
      const bMid = b.slice(prefix, b.length - suffix);
      mid = sharesAny(aMid, bMid) ? myersOpcodes(aMid, bMid) ?? replaceAll(aCount, bCount) : replaceAll(aCount, bCount);
    }
    for (const op of mid) ops.push(shift(op, prefix));
  }
  if (suffix > 0) ops.push({ kind: 'equal', i1: a.length - suffix, i2: a.length, j1: b.length - suffix, j2: b.length });
  return ops;
}

function groupOpcodes(opcodes: readonly Opcode[]): Opcode[][] {
  const codes = opcodes.filter((op) => op.i1 !== op.i2 || op.j1 !== op.j2).map((op) => ({ ...op }));
  if (codes.length === 0 || codes.every((op) => op.kind === 'equal')) return [];
  const head = codes[0];
  if (head?.kind === 'equal') {
    const span = Math.min(CONTEXT, head.i2 - head.i1);
    head.i1 = head.i2 - span;
    head.j1 = head.j2 - span;
  }
  const tail = codes[codes.length - 1];
  if (tail?.kind === 'equal') {
    const span = Math.min(CONTEXT, tail.i2 - tail.i1);
    tail.i2 = tail.i1 + span;
    tail.j2 = tail.j1 + span;
  }
  const groups: Opcode[][] = [];
  let group: Opcode[] = [];
  const close = (): void => {
    if (group.some((op) => op.kind !== 'equal')) groups.push(group);
    group = [];
  };
  for (const code of codes) {
    if (code.kind === 'equal' && code.i2 - code.i1 > CONTEXT * 2) {
      group.push({ kind: 'equal', i1: code.i1, i2: code.i1 + CONTEXT, j1: code.j1, j2: code.j1 + CONTEXT });
      close();
      group.push({ kind: 'equal', i1: code.i2 - CONTEXT, i2: code.i2, j1: code.j2 - CONTEXT, j2: code.j2 });
    } else {
      group.push(code);
    }
  }
  close();
  return groups;
}

function emit(a: readonly string[], b: readonly string[], group: readonly Opcode[], room: number): { hunk: FeedPatchHunk; cut: boolean } {
  const lines: string[] = [];
  let oldLines = 0;
  let newLines = 0;
  let cut = false;
  const push = (prefix: string, text: string, old: boolean, neu: boolean): void => {
    if (old) oldLines += 1;
    if (neu) newLines += 1;
    if (lines.length < room) lines.push(prefix + text);
    else cut = true;
  };
  for (const op of group) {
    if (op.kind === 'equal') {
      for (let i = op.i1; i < op.i2; i++) push(' ', a[i] ?? '', true, true);
    } else if (op.kind === 'delete') {
      for (let i = op.i1; i < op.i2; i++) push('-', a[i] ?? '', true, false);
    } else {
      for (let j = op.j1; j < op.j2; j++) push('+', b[j] ?? '', false, true);
    }
  }
  const start = group[0];
  return {
    hunk: {
      oldStart: oldLines === 0 ? 0 : (start?.i1 ?? 0) + 1,
      oldLines,
      newStart: newLines === 0 ? 0 : (start?.j1 ?? 0) + 1,
      newLines,
      lines,
    },
    cut,
  };
}

function buildHunks(a: readonly string[], b: readonly string[]): { hunks: FeedPatchHunk[]; truncated: boolean } {
  const hunks: FeedPatchHunk[] = [];
  let room = FEED_PATCH_LINES;
  for (const group of groupOpcodes(diffOpcodes(a, b))) {
    if (room === 0) return { hunks, truncated: true };
    const { hunk, cut } = emit(a, b, group, room);
    if (hunk.lines.length === 0) continue;
    hunks.push(hunk);
    room -= hunk.lines.length;
    if (cut) return { hunks, truncated: true };
  }
  return { hunks, truncated: false };
}

export function textPairToHunks(oldText: string, newText: string): { hunks: FeedPatchHunk[]; truncated: boolean } {
  if (exceeds(oldText) || exceeds(newText)) return { hunks: [], truncated: true };
  if (oldText === newText) return { hunks: [], truncated: false };
  return buildHunks(linesOf(oldText), linesOf(newText));
}
