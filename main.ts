// Nonogram solver for make.fun's nonogram-solver-01 bounty.
//
// The puzzles are random planted grids, so plain line solving resolves only
// a percent or so of cells: the engine is built around probing. Each line is
// solved exactly by a small DFA (states: gap before block j / inside block
// j); forward and backward reachable-state sets give, for every cell,
// whether it can still be filled or emptied in some placement consistent
// with the clue and the cells already known. Propagation applies those
// deductions to a fixed point. Probing then tries every unknown cell both
// ways on copies: a value whose trial contradicts is ruled out, and cells
// both trials agree on are set; this repeats until a full pass moves
// nothing. A depth-first search branches (first unknown cell of the line
// with the fewest unknowns) on whatever probing leaves open.
//
// One 60 s wall covers the whole set of 10: a global deadline at ~54 s,
// small grids first, and a format-valid all-'.' answer written up front for
// every instance and overwritten as solutions land.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const START = Date.now();
const DEADLINE = START + 54000;

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

interface Puzzle {
  w: number;
  h: number;
  rows: number[][];
  cols: number[][];
}

/** Per-line state machine for one clue. */
interface Machine {
  n: number; // line length
  transF: Int32Array; // successor state on a filled cell, or -1
  transE: Int32Array; // successor state on an empty cell, or -1
  accept: Uint8Array; // states the line may end in
}

function buildMachine(clue: number[], n: number): Machine {
  const k = clue.length;
  // States: gap states 0..k (state j = "about to place block j"), then run
  // states for each block: block j with r cells placed (r = 1..clue[j]).
  let total = k + 1;
  const runBase: number[] = [];
  for (let j = 0; j < k; j++) {
    runBase.push(total);
    total += clue[j];
  }
  const transF = new Int32Array(total).fill(-1);
  const transE = new Int32Array(total).fill(-1);
  const accept = new Uint8Array(total);
  for (let j = 0; j <= k; j++) {
    transE[j] = j; // a gap absorbs empty cells
    if (j < k) transF[j] = runBase[j]; // first cell of block j (r = 1)
  }
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let r = 1; r <= len; r++) {
      const s = runBase[j] + (r - 1);
      if (r < len) transF[s] = s + 1;
      else transE[s] = j + 1; // block complete: an empty cell moves to the next gap
    }
  }
  accept[k] = 1; // ended in the final gap
  if (k > 0) accept[runBase[k - 1] + clue[k - 1] - 1] = 1; // last block ends at the line's end
  return { n, transF, transE, accept };
}

class Timeout extends Error {}
class CapError extends Error {}

interface Solver {
  puz: Puzzle;
  rowM: Machine[];
  colM: Machine[];
  maxN: number;
  maxS: number;
  // lineDeduce scratch (reused; lineDeduce never re-enters)
  F: Int32Array;
  B: Int32Array;
  Flen: Int32Array;
  Blen: Int32Array;
  mark: Uint8Array;
  vals: Int8Array;
  changes: Int32Array; // packed [index, value] pairs
  // propagation scratch
  rowInQ: Uint8Array;
  colInQ: Uint8Array;
  stack: Int32Array;
  nodes: number;
  trials: number;
  deadline: number;
  capNodes: number; // search throws CapError once nodes passes this
  randState: number; // 0 = deterministic branching; otherwise an LCG state
}

function makeSolver(puz: Puzzle): Solver {
  const rowM = puz.rows.map((c) => buildMachine(c, puz.w));
  const colM = puz.cols.map((c) => buildMachine(c, puz.h));
  let maxS = 0;
  for (const m of [...rowM, ...colM]) maxS = Math.max(maxS, m.transF.length);
  const maxN = Math.max(puz.w, puz.h);
  return {
    puz,
    rowM,
    colM,
    maxN,
    maxS,
    F: new Int32Array((maxN + 1) * maxS),
    B: new Int32Array((maxN + 1) * maxS),
    Flen: new Int32Array(maxN + 1),
    Blen: new Int32Array(maxN + 1),
    mark: new Uint8Array(maxS),
    vals: new Int8Array(maxN),
    changes: new Int32Array(2 * maxN),
    rowInQ: new Uint8Array(puz.h),
    colInQ: new Uint8Array(puz.w),
    stack: new Int32Array(puz.h + puz.w),
    nodes: 0,
    trials: 0,
    deadline: DEADLINE,
    capNodes: Infinity,
    randState: 0,
  };
}

/** The solver's LCG; only consulted when randState is nonzero. */
function rnd(sv: Solver): number {
  sv.randState = (sv.randState * 1103515245 + 12345) & 0x7fffffff;
  return sv.randState / 0x80000000;
}

/**
 * Exact deduction for one line: fills sv.changes with packed [index, value]
 * forced cells and returns their count, or -1 on contradiction. vals holds
 * the line's current cells.
 */
function lineDeduce(sv: Solver, m: Machine, vals: Int8Array): number {
  const n = m.n;
  const S = m.transF.length;
  const { F, B, Flen, Blen, mark } = sv;
  F[0] = 0;
  Flen[0] = 1;
  for (let i = 0; i < n; i++) {
    const v = vals[i];
    const curOff = i * S;
    const nextOff = (i + 1) * S;
    let len = 0;
    const curLen = Flen[i];
    for (let a = 0; a < curLen; a++) {
      const s = F[curOff + a];
      if (v !== EMPTY) {
        const t = m.transF[s];
        if (t >= 0 && !mark[t]) { mark[t] = 1; F[nextOff + len++] = t; }
      }
      if (v !== FILLED) {
        const t = m.transE[s];
        if (t >= 0 && !mark[t]) { mark[t] = 1; F[nextOff + len++] = t; }
      }
    }
    for (let b = 0; b < len; b++) mark[F[nextOff + b]] = 0;
    if (len === 0) return -1;
    Flen[i + 1] = len;
  }
  let blen = 0;
  const nOff = n * S;
  for (let a = 0; a < Flen[n]; a++) {
    const s = F[nOff + a];
    if (m.accept[s]) B[nOff + blen++] = s;
  }
  if (blen === 0) return -1;
  Blen[n] = blen;
  for (let i = n - 1; i >= 0; i--) {
    const bOff = (i + 1) * S;
    const bLen = Blen[i + 1];
    for (let b = 0; b < bLen; b++) mark[B[bOff + b]] = 1;
    const v = vals[i];
    const fOff = i * S;
    let len = 0;
    const fLen = Flen[i];
    for (let a = 0; a < fLen; a++) {
      const s = F[fOff + a];
      let ok = false;
      if (v !== EMPTY) { const t = m.transF[s]; if (t >= 0 && mark[t]) ok = true; }
      if (!ok && v !== FILLED) { const t = m.transE[s]; if (t >= 0 && mark[t]) ok = true; }
      if (ok) B[fOff + len++] = s;
    }
    for (let b = 0; b < bLen; b++) mark[B[bOff + b]] = 0;
    if (len === 0) return -1;
    Blen[i] = len;
  }
  let out = 0;
  for (let i = 0; i < n; i++) {
    if (vals[i] !== UNKNOWN) continue;
    const bOff = (i + 1) * S;
    const bLen = Blen[i + 1];
    for (let b = 0; b < bLen; b++) mark[B[bOff + b]] = 1;
    let canF = false;
    let canE = false;
    const fOff = i * S;
    const fLen = Flen[i];
    for (let a = 0; a < fLen; a++) {
      const s = F[fOff + a];
      if (!canF) { const t = m.transF[s]; if (t >= 0 && mark[t]) canF = true; }
      if (!canE) { const t = m.transE[s]; if (t >= 0 && mark[t]) canE = true; }
      if (canF && canE) break;
    }
    for (let b = 0; b < bLen; b++) mark[B[bOff + b]] = 0;
    if (!canF && !canE) return -1;
    if (!canF) { sv.changes[out++] = i; sv.changes[out++] = EMPTY; }
    else if (!canE) { sv.changes[out++] = i; sv.changes[out++] = FILLED; }
  }
  return out / 2;
}

/**
 * Propagate line deductions to a fixed point, mutating grid. Seeds are the
 * lines to examine first (rows 0..h-1, columns h..h+w-1); null seeds every
 * line. Returns false on contradiction.
 */
function propagate(sv: Solver, grid: Int8Array, seeds: number[] | null): boolean {
  const { w, h } = sv.puz;
  const { stack, rowInQ, colInQ, vals } = sv;
  let sp = 0;
  const push = (line: number): void => {
    if (line < h) {
      if (!rowInQ[line]) { rowInQ[line] = 1; stack[sp++] = line; }
    } else if (!colInQ[line - h]) {
      colInQ[line - h] = 1;
      stack[sp++] = line;
    }
  };
  if (seeds === null) {
    for (let i = 0; i < h + w; i++) push(i);
  } else {
    for (const s of seeds) push(s);
  }
  // On a contradiction exit the queue must be drained: lines still flagged
  // would otherwise stay muted for every later call on this solver.
  const drain = (): void => {
    while (sp > 0) {
      const l = stack[--sp];
      if (l < h) rowInQ[l] = 0;
      else colInQ[l - h] = 0;
    }
  };
  while (sp > 0) {
    const line = stack[--sp];
    if (line < h) {
      rowInQ[line] = 0;
      const r = line;
      for (let c = 0; c < w; c++) vals[c] = grid[r * w + c];
      const cnt = lineDeduce(sv, sv.rowM[r], vals.subarray(0, w));
      if (cnt < 0) { drain(); return false; }
      for (let i = 0; i < cnt; i++) {
        const c = sv.changes[2 * i];
        grid[r * w + c] = sv.changes[2 * i + 1];
        push(h + c);
      }
    } else {
      const c = line - h;
      colInQ[c] = 0;
      for (let r = 0; r < h; r++) vals[r] = grid[r * w + c];
      const cnt = lineDeduce(sv, sv.colM[c], vals.subarray(0, h));
      if (cnt < 0) { drain(); return false; }
      for (let i = 0; i < cnt; i++) {
        const r = sv.changes[2 * i];
        grid[r * w + c] = sv.changes[2 * i + 1];
        push(r);
      }
    }
  }
  return true;
}

function countUnknown(grid: Int8Array): number {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

/**
 * Probing on grid (mutated in place): propagate, then repeatedly try every
 * unknown cell both ways; rule out contradicting values, adopt cells both
 * trials agree on. Returns 0 contradiction, 1 stuck, 2 solved.
 */
function probe(sv: Solver, grid: Int8Array, seeds: number[] | null): number {
  const { w, h } = sv.puz;
  if (!propagate(sv, grid, seeds)) return 0;
  if (countUnknown(grid) === 0) return 2;
  const gA = new Int8Array(grid.length);
  const gB = new Int8Array(grid.length);
  let moved = true;
  while (moved) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if ((++sv.trials & 63) === 0 && Date.now() > sv.deadline) throw new Timeout();
      const r = Math.floor(cell / w);
      const c = cell % w;
      const seed = [r, h + c];
      gA.set(grid);
      gA[cell] = FILLED;
      const okA = propagate(sv, gA, seed);
      if (okA && countUnknown(gA) === 0) {
        grid.set(gA);
        return 2;
      }
      gB.set(grid);
      gB[cell] = EMPTY;
      const okB = propagate(sv, gB, seed);
      if (okB && countUnknown(gB) === 0 && !okA) {
        grid.set(gB);
        return 2;
      }
      if (!okA && !okB) return 0;
      let changed = false;
      if (!okA) {
        grid.set(gB);
        changed = true;
      } else if (!okB) {
        grid.set(gA);
        changed = true;
      } else {
        const lines = new Set<number>();
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && gA[i] !== UNKNOWN && gA[i] === gB[i]) {
            grid[i] = gA[i];
            lines.add(Math.floor(i / w));
            lines.add(h + (i % w));
          }
        }
        if (lines.size > 0) {
          if (!propagate(sv, grid, [...lines])) return 0;
          if (countUnknown(grid) === 0) return 2;
          changed = true;
        }
      }
      if (changed) moved = true;
    }
  }
  return countUnknown(grid) === 0 ? 2 : 1;
}

/**
 * Branch cell: an unknown cell of a line with the fewest unknown cells.
 * Deterministic (first such cell) while randState is 0; on randomized
 * restarts, a uniform pick among the unknown cells of all such lines.
 */
function branchCell(sv: Solver, grid: Int8Array): number {
  const { w, h } = sv.puz;
  let best = -1;
  let bestCount = Infinity;
  const cand: number[] = [];
  for (let r = 0; r < h; r++) {
    let cnt = 0;
    let first = -1;
    for (let c = 0; c < w; c++) {
      if (grid[r * w + c] === UNKNOWN) {
        cnt++;
        if (first < 0) first = r * w + c;
      }
    }
    if (cnt > 0 && cnt < bestCount) { bestCount = cnt; best = first; cand.length = 0; }
    if (sv.randState !== 0 && cnt === bestCount && cnt > 0) {
      for (let c = 0; c < w; c++) if (grid[r * w + c] === UNKNOWN) cand.push(r * w + c);
    }
  }
  for (let c = 0; c < w; c++) {
    let cnt = 0;
    let first = -1;
    for (let r = 0; r < h; r++) {
      if (grid[r * w + c] === UNKNOWN) {
        cnt++;
        if (first < 0) first = r * w + c;
      }
    }
    if (cnt > 0 && cnt < bestCount) { bestCount = cnt; best = first; cand.length = 0; }
    if (sv.randState !== 0 && cnt === bestCount && cnt > 0) {
      for (let r = 0; r < h; r++) if (grid[r * w + c] === UNKNOWN) cand.push(r * w + c);
    }
  }
  if (sv.randState !== 0 && cand.length > 0) return cand[Math.floor(rnd(sv) * cand.length)];
  return best;
}

/** Depth-first search; each node settles by probing. */
function search(sv: Solver, grid: Int8Array, seeds: number[] | null): Int8Array | null {
  if (++sv.nodes > sv.capNodes) throw new CapError();
  const status = probe(sv, grid, seeds);
  if (status === 0) return null;
  if (status === 2) return grid;
  const cell = branchCell(sv, grid);
  if (cell < 0) return grid;
  const { w, h } = sv.puz;
  const r = Math.floor(cell / w);
  const c = cell % w;
  const order = sv.randState !== 0 && rnd(sv) < 0.5 ? [EMPTY, FILLED] : [FILLED, EMPTY];
  for (const v of order) {
    const child = Int8Array.from(grid);
    child[cell] = v;
    const got = search(sv, child, [r, h + c]);
    if (got !== null) return got;
  }
  return null;
}

/**
 * Solve one puzzle by the deadline: one deterministic probing search with a
 * node cap, then randomized restarts (random branch cells and value order)
 * until the deadline. Hard draws vary enormously with the first few branch
 * choices, so restarts buy real probability.
 */
function solvePuzzle(puz: Puzzle, deadline: number): Int8Array | null {
  const sv = makeSolver(puz);
  sv.deadline = deadline;
  const cap = puz.w * puz.h > 2600 ? 8 : 20;
  const attempt = (): Int8Array | null => search(sv, new Int8Array(puz.w * puz.h), null);
  sv.capNodes = cap;
  try {
    const got = attempt();
    if (got !== null) return got;
  } catch (e) {
    if (e instanceof Timeout) return null;
    if (!(e instanceof CapError)) throw e;
  }
  sv.randState = ((Date.now() ^ (puz.w * 1315423911) ^ (puz.h * 2654435761)) >>> 0) || 1;
  while (Date.now() < deadline - 120) {
    sv.capNodes = sv.nodes + cap;
    try {
      const got = attempt();
      if (got !== null) return got;
      return null; // tree exhausted under the cap: no solution down this road
    } catch (e) {
      if (e instanceof Timeout) return null;
      if (!(e instanceof CapError)) throw e;
    }
  }
  return null;
}

function readPuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [w, h] = lines[0]!.trim().split(/\s+/).map(Number) as [number, number];
  const clue = (l: string): number[] => {
    const t = l.trim();
    return t === '0' || t === '' ? [] : t.split(/\s+/).map(Number);
  };
  return {
    w,
    h,
    rows: lines.slice(1, 1 + h).map(clue),
    cols: lines.slice(1 + h, 1 + h + w).map(clue),
  };
}

function gridText(puz: Puzzle, grid: Int8Array | null): string {
  const out: string[] = [];
  for (let r = 0; r < puz.h; r++) {
    let row = '';
    for (let c = 0; c < puz.w; c++) row += grid !== null && grid[r * puz.w + c] === FILLED ? '#' : '.';
    out.push(row);
  }
  return out.join('\n') + '\n';
}

function main(): void {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(I)
    .filter((id) => {
      try {
        return statSync(join(I, id)).isDirectory() && statSync(join(I, id, 'puzzle.txt')).isFile();
      } catch {
        return false;
      }
    })
    .sort();
  const puzzles = new Map<string, Puzzle>();
  for (const id of ids) {
    const puz = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    puzzles.set(id, puz);
    // Insurance: a format-valid answer for every instance, overwritten below.
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), gridText(puz, null));
  }
  // Small grids first: bank their points before the big ones eat the clock.
  const order = [...ids].sort((a, b) => {
    const pa = puzzles.get(a)!;
    const pb = puzzles.get(b)!;
    return pa.w * pa.h - pb.w * pb.h;
  });
  const done = new Set<string>();
  const tryInstance = (id: string, cap: number): void => {
    const puz = puzzles.get(id)!;
    const solved = solvePuzzle(puz, cap);
    if (solved !== null) {
      writeFileSync(join(O, id, 'solution.txt'), gridText(puz, solved));
      done.add(id);
    }
  };
  // Pass 1: every instance gets a slice, mid-size grids (the reliable
  // points) weighted heavier than the long-shot big ones.
  for (let i = 0; i < order.length; i++) {
    const remaining = DEADLINE - Date.now();
    if (remaining < 250) break;
    const id = order[i]!;
    const puz = puzzles.get(id)!;
    const left = order.length - i;
    const weight = puz.w * puz.h <= 2600 ? 3 : 1.5;
    const cap = Math.min(DEADLINE, Date.now() + Math.max(1500, (remaining / left) * weight));
    tryInstance(id, cap);
  }
  // Pass 2: leftover time goes back to whatever is still open, smallest first.
  for (const id of order) {
    if (done.has(id)) continue;
    const remaining = DEADLINE - Date.now();
    if (remaining < 400) break;
    const left = order.filter((x) => !done.has(x)).length;
    const cap = Math.min(DEADLINE, Date.now() + Math.max(1200, (remaining / left) * 1.5));
    tryInstance(id, cap);
  }
}

if (!process.env.MAKEFUN_NO_MAIN) main();

export { solvePuzzle, readPuzzle, makeSolver, propagate, probe, search, buildMachine, lineDeduce };
