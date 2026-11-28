// A fast line diff that returns, for every input, exactly the patch makefun-diff 1.0.0 returns.
//
// The semantics are makefun-diff's own (vendor header in the kit): lines are cut after every "\n"
// (a "\r" is part of its line; a last line without "\n" is a line too); the common prefix of lines is
// kept, then the common suffix of what is left; between them Myers's greedy search runs from the
// first lines, keeping on each diagonal k = x - y the path reaching furthest into the old text, the
// DELETION winning when a deletion and an insertion reach the same point, never moving past either
// text's end and pruning no edge diagonal; the first path to reach both ends is the script. The
// patch format (header, hunks with 3 lines of context, "%" after a line that ends its text with no
// newline) is makefun-diff's as well.
//
// The speed comes from the search's shape: lines are interned to integer ids once, the search runs
// on Int32Array V-arrays (one per edit count d, x = old lines consumed, -1 = unreachable, only the
// diagonals of d's own parity, which sit at even indices of the compact array), all kept in one
// flat buffer (level d at offset d*d) while their total size is small, and the one optimal path is
// recovered by walking the stored arrays back from the end state, re-applying the search's own
// choice rule at every step (which depends only on the previous array, so the recovered path is
// the search's path, component for component). Past the flat buffer's budget only every
// SPARSE_EVERY-th level is kept and the gaps are recomputed during the walk back, so memory stays
// bounded on large edit distances.

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** The flat trace buffer holds every level while their entries (sum of 2d+1 over d) stay under this. */
const FULL_STORE_MAX_ENTRIES = 30_000_000;
const SPARSE_EVERY = 64;

/**
 * One level of the search: from level d-1's array (index k + (d-1), -1 unreachable) build level d's
 * in `cur` (index k + d). Only even indices are diagonals of d's parity; the rest are never read.
 * A, B are the line-id arrays, read from a0 / b0; N, M the middle lengths.
 */
function computeLevel(prev, d, cur, A, a0, B, b0, N, M) {
  const maxJ = 2 * d;
  for (let j = 0; j <= maxJ; j += 2) {
    const k = j - d;
    // The deletion's path is level d-1's diagonal k-1 (index j-2), the insertion's k+1 (index j).
    const delP = j >= 2 ? prev[j - 2] : -1;
    const insP = j <= maxJ - 2 ? prev[j] : -1;
    let x;
    if (delP !== -1 && delP < N) {
      // The deletion, unless only the insertion is possible or it reaches strictly further.
      if (insP === -1 || insP - k > M || delP + 1 >= insP) x = delP + 1;
      else x = insP;
    } else if (insP !== -1 && insP - k <= M) {
      x = insP;
    } else {
      cur[j] = -1;
      continue;
    }
    // The snake: every line equal in both, as far as it goes.
    let y = x - k;
    while (x < N && y < M && A[a0 + x] === B[b0 + y]) {
      x++;
      y++;
    }
    cur[j] = x;
  }
}

/** Level 0's single entry: the point the empty path reaches along diagonal 0. */
function level0X(A, a0, B, b0, N, M) {
  let x = 0;
  while (x < N && x < M && A[a0 + x] === B[b0 + x]) x++;
  return x;
}

/**
 * The edit runs of the middle A[a0, a0+N) into B[b0, b0+M): [{ kind, count }] in order, the search's
 * own path, runs of one kind merged exactly as the reference's components merge.
 */
function editRuns(A, a0, B, b0, N, M) {
  if (N === 0 && M === 0) return [];
  const kEnd = N - M;

  // The forward search. Levels are views into one flat buffer (level d at offset d*d) while the
  // stored entries stay under budget; past that, standalone arrays with sparse checkpoints.
  let capLevels = 1024;
  let buf = new Int32Array(capLevels * capLevels);
  buf[0] = level0X(A, a0, B, b0, N, M);
  let storedEntries = 1;
  let full = true; // every level so far is in buf
  const checkpoints = new Map(); // level -> standalone array, only past the budget
  let prev = buf.subarray(0, 1);
  let dStar = kEnd === 0 && prev[0] === N ? 0 : -1;
  let d = 0;
  while (dStar < 0) {
    d++;
    let cur;
    if (full && storedEntries + 2 * d + 1 <= FULL_STORE_MAX_ENTRIES) {
      if (d + 1 > capLevels) {
        // Grow the buffer (capacity in levels doubles); re-view the previous level in the new one.
        const grown = new Int32Array(capLevels * 4 * capLevels);
        grown.set(buf);
        buf = grown;
        capLevels *= 2;
        prev = buf.subarray((d - 1) * (d - 1), (d - 1) * (d - 1) + 2 * (d - 1) + 1);
      }
      cur = buf.subarray(d * d, d * d + 2 * d + 1);
      storedEntries += 2 * d + 1;
    } else {
      full = false;
      cur = new Int32Array(2 * d + 1);
      if (d % SPARSE_EVERY === 0) checkpoints.set(d, cur);
    }
    computeLevel(prev, d, cur, A, a0, B, b0, N, M);
    if (kEnd >= -d && kEnd <= d && ((d - kEnd) & 1) === 0 && cur[kEnd + d] === N) {
      dStar = d;
      if (!full && !checkpoints.has(d)) checkpoints.set(d, cur);
    }
    prev = cur;
  }
  const fullTop = full ? dStar : Math.floor(Math.sqrt(FULL_STORE_MAX_ENTRIES));
  // The stored level for the walk: buf views up to the budget's last full level, checkpoints past it.
  const levelAt = (lv) => {
    if (lv <= fullTop && (full || lv * lv + 2 * lv + 1 <= FULL_STORE_MAX_ENTRIES)) {
      return buf.subarray(lv * lv, lv * lv + 2 * lv + 1);
    }
    return checkpoints.get(lv);
  };

  // Walk the path back from (dStar, kEnd) to (0, 0), segment by segment between stored levels;
  // events are collected in reverse (each step: its snake, then its edit).
  const evKind = [];
  const evCount = [];
  const levels = [];
  for (let i = 0; i <= dStar; i++) if (levelAt(i) !== undefined) levels.push(i);
  let k = kEnd;
  for (let s = levels.length - 1; s > 0; s--) {
    const hi = levels[s];
    const lo = levels[s - 1];
    let seg;
    if (hi === lo + 1) {
      seg = [levelAt(lo), levelAt(hi)];
    } else {
      seg = new Array(hi - lo + 1);
      seg[0] = levelAt(lo);
      for (let dd = lo + 1; dd <= hi; dd++) {
        seg[dd - lo] = new Int32Array(2 * dd + 1);
        computeLevel(seg[dd - lo - 1], dd, seg[dd - lo], A, a0, B, b0, N, M);
      }
    }
    for (let dd = hi; dd > lo; dd--) {
      const curArr = seg[dd - lo];
      const prevArr = seg[dd - lo - 1];
      const j = k + dd;
      const xCur = curArr[j];
      const delP = j >= 2 ? prevArr[j - 2] : -1;
      const insP = j <= 2 * dd - 2 ? prevArr[j] : -1;
      let preX;
      let kind;
      // The search's own rule at this state: the deletion when it reaches at least as far.
      if (delP !== -1 && delP < N && (insP === -1 || insP - k > M || delP + 1 >= insP)) {
        preX = delP + 1;
        kind = DEL;
      } else {
        preX = insP;
        kind = INS;
      }
      const snake = xCur - preX;
      if (snake > 0) {
        evKind.push(KEEP);
        evCount.push(snake);
      }
      evKind.push(kind);
      evCount.push(1);
      k = kind === DEL ? k - 1 : k + 1;
    }
  }
  const x0 = levelAt(0)[0];
  if (x0 > 0) {
    evKind.push(KEEP);
    evCount.push(x0);
  }
  const runs = [];
  for (let i = evKind.length - 1; i >= 0; i--) {
    const kind = evKind[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === kind) last.count += evCount[i];
    else runs.push({ kind, count: evCount[i] });
  }
  return runs;
}

/** makefun-diff 1.0.0's patch of input.old into input.new, computed the fast way. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aParts = input.old.split('\n');
  const bParts = input.new.split('\n');
  const aLast = aParts.length - 1;
  const bLast = bParts.length - 1;
  const n = aParts[aLast] === '' ? aLast : aParts.length;
  const m = bParts[bLast] === '' ? bLast : bParts.length;

  // Lines to ids: a line is its text plus whether it ends in "\n" (every part but a text's last has
  // one), so lines with and without the newline intern apart and equal lines share an id.
  const mapNL = new Map();
  const mapBare = new Map();
  let nextId = 0;
  const aIds = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const map = i < aLast ? mapNL : mapBare;
    const key = aParts[i];
    let id = map.get(key);
    if (id === undefined) {
      id = nextId++;
      map.set(key, id);
    }
    aIds[i] = id;
  }
  const bIds = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const map = i < bLast ? mapNL : mapBare;
    const key = bParts[i];
    let id = map.get(key);
    if (id === undefined) {
      id = nextId++;
      map.set(key, id);
    }
    bIds[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  const mid = editRuns(aIds, prefix, bIds, prefix, n - prefix - suffix, m - prefix - suffix);
  for (const r of mid) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  // A line as the patch writes it: its op, the line, a newline, and "%" on its own line when the
  // line ends its text without one (only a text's last line can).
  const writtenA = (op, i) => (i < aLast ? `${op}${aParts[i]}\n` : `${op}${aParts[i]}\n%\n`);
  const writtenB = (op, i) => (i < bLast ? `${op}${bParts[i]}\n` : `${op}${bParts[i]}\n%\n`);
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(writtenA('=', at));
      for (let i = 0; i < c.dels; i++) out.push(writtenA('-', c.o + i));
      for (let i = 0; i < c.ins; i++) out.push(writtenB('+', c.p + i));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(writtenA('=', at));
  }
  return out.join('');
}
