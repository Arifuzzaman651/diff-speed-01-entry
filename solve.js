// Fast drop-in for makefun-diff 1.0.0: returns make.fun's own patch of { old, new }.
// Own implementation of the rule in vendor/makefun-diff/index.js (same tie-breaks,
// same prefix/suffix trim, same Myers greedy search), written for speed:
// lines are interned to integer ids (sliced strings share the parent buffer),
// Myers runs on Int32Arrays with every V row kept for an exact backtrack.
// The id arrays carry a sentinel past the end (-1 old, -2 new, ids are >= 0),
// so a snake is one comparison per line; the V rows live in one scratch
// buffer reused across cases instead of a fresh typed array per row.

const KEEP = 0;
const DEL = 1;
const INS = 2;

/** Scratch buffer for the Myers V rows, grown as needed, reused across cases. */
let vbuf = new Int32Array(1 << 24);
let vcap = 1 << 24;

/** Line bounds of a text: starts/ends (end includes the "\n" when present). */
function lineBounds(text) {
  let count = 0;
  let pos = -1;
  while ((pos = text.indexOf('\n', pos + 1)) !== -1) count++;
  if (text.length !== 0 && text.charCodeAt(text.length - 1) !== 10) count++;
  const starts = new Int32Array(count);
  const ends = new Int32Array(count);
  let s = 0;
  for (let i = 0; i < count; i++) {
    const nl = text.indexOf('\n', s);
    if (nl === -1) {
      starts[i] = s;
      ends[i] = text.length;
      break;
    }
    starts[i] = s;
    ends[i] = nl + 1;
    s = nl + 1;
  }
  return { starts, ends, count };
}

/** A line as the patch writes it: op + line, plus "%" on its own line when it had no newline. */
function written(op, text, start, end) {
  if (end > start && text.charCodeAt(end - 1) === 10) return op + text.slice(start, end);
  return op + text.slice(start, end) + '\n%\n';
}

/**
 * Myers forward search on the middle regions A (length n) and B (length m),
 * each with a sentinel past the end. Returns { rows, D, kStar }: rows[d] is the
 * V row of d edits (x = old lines consumed, -1 = no path), D the edit
 * distance, kStar the terminal diagonal. The first path to reach both ends,
 * scanning k ascending at each d, is the one found: deletion wins a tie.
 */
function myers(A, B, n, m) {
  const rows = [];
  let x = 0;
  let y = 0;
  while (A[x] === B[y]) {
    x++;
    y++;
  }
  let cur = vbuf.subarray(0, 1);
  cur[0] = x;
  rows[0] = cur;
  let D = 0;
  let kStar = 0;
  if (x !== n || y !== m) {
    outer: for (let d = 1; ; d++) {
      // Row d needs (d+1) entries at triangular offset d*(d+1)/2; rows 0..d-1
      // occupy exactly that many entries, so growing copies just those.
      const off = (d * (d + 1)) >> 1;
      const need = off + d + 1;
      if (need > vcap) {
        let cap = vcap;
        while (cap < need) cap *= 2;
        const nb = new Int32Array(cap);
        nb.set(vbuf.subarray(0, off));
        vbuf = nb;
        vcap = cap;
        for (let r = 0; r < d; r++) {
          const o = (r * (r + 1)) >> 1;
          rows[r] = vbuf.subarray(o, o + r + 1);
        }
      }
      cur = vbuf.subarray(off, off + d + 1);
      const prev = rows[d - 1];
      let xDel = -1;
      for (let j = 0, k = -d; j <= d; j++, k += 2) {
        const xIns = j < d ? prev[j] : -1;
        let xx;
        if (xDel >= 0 && xDel < n && (xIns < 0 || xIns - k - 1 >= m || xDel >= xIns - 1)) {
          xx = xDel + 1; // deletion (also on a tie)
        } else if (xIns >= 0 && xIns - k - 1 < m) {
          xx = xIns; // insertion
        } else {
          cur[j] = -1;
          xDel = xIns;
          continue;
        }
        let yy = xx - k;
        while (A[xx] === B[yy]) {
          xx++;
          yy++;
        }
        cur[j] = xx;
        if (xx === n && yy === m) {
          D = d;
          kStar = k;
          rows[d] = cur;
          break outer;
        }
        xDel = xIns;
      }
      rows[d] = cur;
    }
  }
  return { rows, D, kStar };
}

/** makefun-diff 1.0.0's answer for one case's input { old, new }. */
export function run(input) {
  const oldText = input.old;
  const newText = input.new;

  const a = lineBounds(oldText);
  const b = lineBounds(newText);
  const n = a.count;
  const m = b.count;

  // Intern every distinct line (old lines first, then new) to an integer id.
  const map = new Map();
  let nextId = 0;
  const A = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = oldText.slice(a.starts[i], a.ends[i]);
    let id = map.get(s);
    if (id === undefined) {
      id = nextId++;
      map.set(s, id);
    }
    A[i] = id;
  }
  const B = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const s = newText.slice(b.starts[i], b.ends[i]);
    let id = map.get(s);
    if (id === undefined) {
      id = nextId++;
      map.set(s, id);
    }
    B[i] = id;
  }

  // Longest common prefix, then longest common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;

  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;
  // Middle regions with a sentinel past the end (-1 old, -2 new).
  const A2 = new Int32Array(n2 + 1);
  A2.set(A.subarray(prefix, n - suffix));
  A2[n2] = -1;
  const B2 = new Int32Array(m2 + 1);
  B2.set(B.subarray(prefix, m - suffix));
  B2[m2] = -2;

  const { rows, D, kStar } = myers(A2, B2, n2, m2);

  // Backtrack from (D, kStar), recomputing each predecessor choice with the
  // identical rule; collect segments backward, then reverse.
  const segs = [];
  {
    let d = D;
    let k = kStar;
    let xx = rows[D][(kStar + D) / 2];
    while (d > 0) {
      const prev = rows[d - 1];
      const j = (k + d) / 2;
      const xDel = j > 0 ? prev[j - 1] : -1;
      const xIns = j < d ? prev[j] : -1;
      const canDel = xDel >= 0 && xDel < n2;
      const canIns = xIns >= 0 && xIns - k - 1 < m2;
      const byDel = canDel ? xDel : -2;
      const byIns = canIns ? xIns - 1 : -2;
      let xPre;
      let pk;
      let kind;
      if (byDel >= byIns) {
        xPre = xDel + 1;
        pk = k - 1;
        kind = DEL;
      } else {
        xPre = xIns;
        pk = k + 1;
        kind = INS;
      }
      const snake = xx - xPre;
      if (snake > 0) segs.push([KEEP, snake]);
      segs.push([kind, 1]);
      xx = kind === DEL ? xDel : xIns;
      k = pk;
      d--;
    }
    if (xx > 0) segs.push([KEEP, xx]);
    segs.reverse();
  }

  // Runs: prefix KEEP, the middle script, suffix KEEP; merge same-kind neighbours.
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  pushRun(KEEP, prefix);
  for (let i = 0; i < segs.length; i++) pushRun(segs[i][0], segs[i][1]);
  pushRun(KEEP, suffix);

  // Change runs: each a stretch of deletions then insertions between kept lines.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const r = runs[i];
    if (r[0] === KEEP) {
      o += r[1];
      p += r[1];
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r[0] === DEL) {
      c.dels += r[1];
      o += r[1];
      deleted += r[1];
    } else {
      c.ins += r[1];
      p += r[1];
      inserted += r[1];
    }
  }

  // Hunks: change runs at most 6 kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  const aS = a.starts;
  const aE = a.ends;
  const bS = b.starts;
  const bE = b.ends;
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) out.push(written('=', oldText, aS[at], aE[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', oldText, aS[c.o + i], aE[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', newText, bS[c.p + i], bE[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldText, aS[at], aE[at]));
  }
  return out.join('');
}
