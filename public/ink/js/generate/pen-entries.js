// The pen's entries (page-view.js, "Schreiben zeigen"): every stroke and highlighter band of
// a laid-out document in the order the pen writes them (pen.js penOrder), and where the pen
// is in them.
//
// A text of 400 000 characters has some 480 000 entries.  page-view.js once built them anew
// (with a string key each) after every layout and walked all of them in every frame of the
// pen: what it writes next, what waits, what each page shows.  Here they are kept from one
// layout to the next from the first page that changed on (the layout worker hands a page that
// came out as before back as the same object, and its pen order compares equal), an entry's
// key is made only when it is asked for, and the pen keeps its place: the first entry not yet
// behind it, and the points written but not shown yet, kept up to date as it moves.  A frame
// of the pen then looks at the entries of the pages it draws and a few around the pen, however
// long the text is; what it shows is entry for entry the same as before.
//
// An entry j: page P[j], stroke I[j] (a band: -1 - its index), item K[j] (bands first, then the
// strokes with points: page-view.js pageItems), need[j], owner O[j] (a piece, -1: none), pts[j]
// (points), rank R[j] (how many entries of its owner come before it).  `need` never decreases
// along the entries (penOrder), so the ones whose pieces are settled are a prefix of them.

/** The exact first, middle and last points: a stroke that moves or changes changes them. */
const sig = (p, step) => { const n = p.length, m = step * Math.floor(n / (2 * step)); return `${n}:${p[0]},${p[1]},${p[m]},${p[m + 1]},${p[n - step]},${p[n - step + 1]}`; };
/** An item's key: the same for the same ink in the same style (page-view.js: a canvas is
 *  compared with a page by these). */
export const bandKey = (b) => `b${b.color}:${sig(b.points, 2)}`;
export const strokeKey = (page, i) => {
  const st = page.styles ? page.styles[i] : null;
  return `${st ? `${st.color || ''}${st.bold ? '+' : ''}` : ''}:${sig(page.strokes[i], 3)}`;
};
const itemKey = (page, i) => (i < 0 ? bandKey(page.bands[-1 - i]) : strokeKey(page, i));

// Per page object: its bands, and for each stroke its item (-1: no points, no item).
const infoCache = new WeakMap();
function pageInfo(page) {
  let c = infoCache.get(page);
  if (c) return c;
  const nb = (page.bands || []).length, sk = new Int32Array(page.strokes.length).fill(-1);
  let k = nb;
  page.strokes.forEach((q, i) => { if (q.length) sk[i] = k++; });
  c = { nb, sk, count: k };
  infoCache.set(page, c);
  return c;
}

const sameOrder = (a, b) => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let j = 0; j < a.length; j++) if (a[j] !== b[j]) return false;
  return true;
};

/** One entry as an object (what the pen writes, and its key once asked for). */
class Entry {
  constructor(E, j) {
    this.j = j; this.ver = E.ver;
    this.p = E.P[j]; this.i = E.I[j]; this.k = E.K[j]; this.need = E.need[j]; this.owner = E.O[j]; this.pts = E.pts[j]; this.rank = E.R[j];
    this.page = E.pages[this.p];
    this.keyed = undefined;
  }
  get key() { return this.keyed === undefined ? (this.keyed = `${this.p}/${itemKey(this.page, this.i)}`) : this.keyed; }
}

export class PenEntries {
  constructor() {
    this.N = -1;                    // the document's pieces
    this.n = 0;                     // entries
    this.P = this.I = this.K = this.O = this.R = new Int32Array(0);
    this.need = this.pts = new Float64Array(0);
    this.pages = []; this.orders = []; this.at = [0];      // per page: the page, its pen order, its first entry
    this.lo = []; this.hi = [];     // per page: its owners' range (an owner's entries are looked for there)
    this.cnt = new Int32Array(0);   // entries per owner (index N: no owner)
    this.total = 0;                 // points of all entries
    this.bad = 0;                   // entries whose need is less than the one before (none: penOrder)
    this.odd = 0;                   // entries whose points are no whole number (none: points are counted)
    this.ver = 0; this.from = 0;    // bumped on every change; the first entry it changed
    this.owners = new Map(); this.ownersVer = -1;
    this.t = null;                  // the pen's place (sync)
    this.work = 0;                  // entries looked at, for the tests (page-view.js debug: pen.work)
    this.recounts = 0; this.missed = 0;  // the pen's place counted from scratch; a step not as expected
  }

  get length() { return this.n; }

  /** Takes the document's pages and pen order; false when nothing changed. */
  update(doc, order) {
    const pages = doc.pages, N = doc.total;
    let p = 0;
    if (N !== this.N) this.reset(N);
    else {
      const m = Math.min(pages.length, this.pages.length);
      while (p < m && pages[p] === this.pages[p] && sameOrder(order[p], this.orders[p])) p++;
      if (p === m && pages.length === this.pages.length) return false;
    }
    const from = this.at[p];
    this.cut(from);
    this.pages.length = p; this.orders.length = p; this.at.length = p + 1; this.lo.length = p; this.hi.length = p;
    for (; p < pages.length; p++) this.add(pages[p], order[p], p);
    if (this.odd) { let s = 0; for (let j = 0; j < this.n; j++) s += this.pts[j]; this.total = s; }
    this.ver++; this.from = from;
    return true;
  }

  /** Lets go of everything (the document is gone). */
  clear() {
    this.reset(-1);
    this.P = this.I = this.K = this.O = this.R = new Int32Array(0);
    this.need = this.pts = new Float64Array(0);
    this.owners.clear();
  }

  reset(N) {
    this.N = N; this.n = 0; this.cnt = new Int32Array(N + 1); this.total = 0;
    this.pages = []; this.orders = []; this.at = [0]; this.lo = []; this.hi = [];
    this.bad = 0; this.odd = 0; this.t = null;
  }

  /** Entries from j on go (the pen's place first gives up what it counted of them). */
  cut(from) {
    const t = this.t, N = this.N;
    if (t) {
      for (let j = from; j < t.hiS; j++) this.count(j, -1);
      if (t.hiS > from) t.hiS = from;
      if (t.lo > from) t.lo = from;
    }
    for (let j = from; j < this.n; j++) {
      const o = this.O[j];
      this.cnt[o < 0 ? N : o]--; this.total -= this.pts[j];
      if (j > 0 && this.need[j] < this.need[j - 1]) this.bad--;
      if (!Number.isInteger(this.pts[j])) this.odd--;
    }
    this.work += this.n - from;
    this.n = from;
  }

  grow(n) {
    if (n <= this.P.length) return;
    const cap = Math.max(n, Math.ceil(this.P.length * 1.5), 1024);
    const more = (a, T) => { const b = new T(cap); b.set(a.subarray(0, this.n)); return b; };
    this.P = more(this.P, Int32Array); this.I = more(this.I, Int32Array); this.K = more(this.K, Int32Array);
    this.O = more(this.O, Int32Array); this.R = more(this.R, Int32Array);
    this.need = more(this.need, Float64Array); this.pts = more(this.pts, Float64Array);
  }

  add(page, ord, p) {
    this.pages[p] = page; this.orders[p] = ord;
    let lo = Infinity, hi = -Infinity;
    if (ord) {
      const info = pageInfo(page), N = this.N;
      this.grow(this.n + ord.length / 4);
      for (let j = 0; j < ord.length; j += 4) {
        const i = ord[j], k = i < 0 ? (-1 - i < info.nb ? -1 - i : -1) : (i < info.sk.length ? info.sk[i] : -1);
        if (k < 0) continue;
        const e = this.n++, owner = ord[j + 2], pts = ord[j + 3];
        this.P[e] = p; this.I[e] = i; this.K[e] = k; this.O[e] = owner; this.need[e] = ord[j + 1]; this.pts[e] = pts;
        this.R[e] = this.cnt[owner < 0 ? N : owner]++;
        this.total += pts;
        if (e > 0 && this.need[e] < this.need[e - 1]) this.bad++;
        if (!Number.isInteger(pts)) this.odd++;
        if (owner < lo) lo = owner;
        if (owner > hi) hi = owner;
      }
      this.work += ord.length / 4;
    }
    this.lo[p] = lo; this.hi[p] = hi;
    this.at[p + 1] = this.n;
  }

  entry(j) { return new Entry(this, j); }
  key(j) { return `${this.P[j]}/${itemKey(this.pages[this.P[j]], this.I[j])}`; }
  /** Items on page p (page-view.js pageItems: its bands and its strokes with points). */
  items(p) { return pageInfo(this.pages[p]).count; }

  /** The entries of an owner, in order (looked for on the pages its owners' range holds). */
  of(X) {
    if (this.ownersVer !== this.ver) { this.owners.clear(); this.ownersVer = this.ver; }
    let list = this.owners.get(X);
    if (list) return list;
    const out = [];
    for (let p = 0; p < this.pages.length; p++) {
      if (X < this.lo[p] || X > this.hi[p]) continue;
      for (let j = this.at[p]; j < this.at[p + 1]; j++) if (this.O[j] === X) out.push(j);
      this.work += this.at[p + 1] - this.at[p];
    }
    list = Int32Array.from(out);
    this.owners.set(X, list);
    return list;
  }

  // ---- the pen: { frontier: { q, k } | null, kept: Uint8Array | null, redo: Map owner -> Set of keys } ----

  before(f, j) { const o = this.O[j]; return !f || o < f.q || (o === f.q && this.R[j] < f.k); }

  /** Is entry j on the page for this pen? */
  shownBy(pen, j, settled) {
    if (pen.frontier && this.need[j] > settled) return false;
    const rd = pen.redo.get(this.O[j]);
    if (rd) return rd.has(this.key(j));
    return (!!pen.kept && pen.kept[this.O[j]] === 1) || this.before(pen.frontier, j);
  }

  /** What page p shows for this pen, item by item (1: shown). */
  shown(pen, settled, p) {
    const s = new Uint8Array(this.items(p)), a = this.at[p], b = this.at[p + 1];
    for (let j = a; j < b; j++) if (this.shownBy(pen, j, settled)) s[this.K[j]] = 1;
    this.work += b - a;
    return s;
  }

  /** The keys of an owner's entries the pen has passed (a piece written again: what of it
   *  stays on the page until the pen writes it anew). */
  passedKeys(X, f) {
    const out = [];
    for (const j of this.of(X)) if (!f || X < f.q || this.R[j] < f.k) out.push(this.key(j));
    return out;
  }

  /** A piece written again that the pen has written whole is done with. */
  redoDone(pen, rewriting) {
    for (const [piece, rd] of pen.redo) {
      if (rewriting.has(piece)) continue;
      let left = false;
      for (const j of this.of(piece)) if (!rd.has(this.key(j))) { left = true; break; }
      if (!left) pen.redo.delete(piece);
    }
  }

  /** The entry the pen writes next: a piece written again first, then the one at the
   *  frontier; null where the next one's pieces are not settled (the pen rests) or nothing is
   *  left. */
  next(pen, settled) {
    const f = pen.frontier, kept = pen.kept;
    if (pen.redo.size) {
      let best = -1;
      for (const [X, rd] of pen.redo) {
        for (const j of this.of(X)) {
          this.work++;
          if (best >= 0 && j > best) break;
          if (!rd.has(this.key(j)) && (!f || this.need[j] <= settled)) { best = j; break; }
        }
      }
      if (best >= 0) return this.entry(best);
    }
    if (!f) return null;
    const t = this.placeOf(pen);
    let j = t ? t.lo : 0;
    // behind the pen or kept: never written again (the place only moves on)
    if (t) {
      while (j < this.n && (this.before(f, j) || (!!kept && kept[this.O[j]] === 1))) j++;
      this.work += j - t.lo;
      t.lo = j;
    }
    for (; j < this.n; j++) {
      this.work++;
      if (this.before(f, j) || pen.redo.has(this.O[j]) || (!!kept && kept[this.O[j]] === 1)) continue;
      return this.need[j] <= settled ? this.entry(j) : null;
    }
    return null;
  }

  /** Points written (in pieces settled) but not yet on the page. */
  waiting(pen, settled) {
    const f = pen.frontier;
    let w = 0;
    const t = f ? this.placeOf(pen) : null;
    if ((f && !t) || this.odd) {
      // a plain walk, in order (the exact sums of before)
      for (let j = 0; j < this.n; j++) if (!this.shownBy(pen, j, settled) && (pen.redo.has(this.O[j]) || (!f || this.need[j] <= settled))) w += this.pts[j];
      this.work += this.n;
      return w;
    }
    w = f ? t.S : 0;
    for (const [X, rd] of pen.redo) {
      for (const j of this.of(X)) { this.work++; if ((f && this.need[j] > settled) || !rd.has(this.key(j))) w += this.pts[j]; }
    }
    return w;
  }

  /** The pen passes entry e (not of a piece written again): the frontier moves past it. */
  pass(pen, e) {
    const f = { q: e.owner, k: e.rank + 1 };
    const t = this.t;
    if (t && t.pen === pen && t.front === pen.frontier && e.ver === this.ver) {
      const X = e.owner, r = e.rank, j = e.j, v = j < t.hiS ? this.pts[j] : 0;
      // the entry the pen writes next is the first of its owner not behind it, so the
      // frontier moves one entry on within a piece, or to the first entry of a later one
      if (X === t.q && r === t.k) {
        t.passed += v;
        if (this.counted(t, X)) t.S -= v;
      } else if (X > t.q && r === 0) {
        if (this.counted(t, t.q)) t.S -= t.sum[t.q] - t.passed;
        for (let Y = t.q + 1; Y < X; Y++) if (this.counted(t, Y)) t.S -= t.sum[Y];
        this.work += X - t.q;
        t.passed = v;
        if (this.counted(t, X)) t.S -= v;
      } else { this.t = null; this.missed++; }      // not as expected: counted anew (sync)
      t.q = f.q; t.k = f.k; t.front = f;
    }
    pen.frontier = f;
  }

  counted(t, X) { return X >= 0 && !(t.kept && t.kept[X] === 1) && !t.redo.has(X); }

  /** Entry j comes into (s = 1) or leaves (s = -1) the settled ones the place counts. */
  count(j, s) {
    const t = this.t, X = this.O[j];
    if (X < 0) return;
    const v = s * this.pts[j];
    t.sum[X] += v;
    const behind = X < t.q || (X === t.q && this.R[j] < t.k);
    if (X === t.q && behind) t.passed += v;
    if (!behind && this.counted(t, X)) t.S += v;
  }

  /** The first entry whose pieces are not all settled. */
  settledEnd(settled) {
    let a = 0, b = this.n;
    while (a < b) { const m = (a + b) >> 1; if (this.need[m] > settled) b = m; else a = m + 1; }
    return a;
  }

  placeOf(pen) {
    const t = this.t;
    return t && t.pen === pen && t.front === pen.frontier && t.ver === this.ver ? t : null;
  }

  /**
   * Brings the pen's place up to date with the entries, the frontier, the pieces written
   * again and the settled pieces; called once a frame before the pen moves.  The place: the
   * first entry not behind the pen nor kept (lo: none before it is ever written again), and
   * per owner the points of its settled entries (sum), of those behind the frontier in its
   * piece (passed), and S: the settled points not shown yet outside the pieces written again.
   */
  sync(pen, settled) {
    const f = pen.frontier;
    if (!f || this.bad || this.odd) { this.t = null; return; }
    let t = this.t;
    if (!t || t.pen !== pen || t.front !== f || t.N !== this.N) {
      t = this.t = { pen, front: f, q: f.q, k: f.k, kept: pen.kept, redo: new Set(pen.redo.keys()), N: this.N, ver: this.ver, settled, hiS: 0, lo: 0, sum: new Float64Array(this.N), passed: 0, S: 0 };
      this.recounts++;
      this.moveHi(this.settledEnd(settled));
      return;
    }
    // pieces written again: their entries are counted apart
    for (const X of t.redo) {
      if (pen.redo.has(X)) continue;
      t.redo.delete(X);
      if (this.counted(t, X)) t.S += this.part(t, X);
    }
    for (const X of pen.redo.keys()) {
      if (t.redo.has(X)) continue;
      if (this.counted(t, X)) t.S -= this.part(t, X);
      t.redo.add(X);
    }
    if (t.ver !== this.ver || t.settled !== settled) { t.ver = this.ver; t.settled = settled; this.moveHi(this.settledEnd(settled)); }
  }

  /** The settled points of owner X not behind the frontier. */
  part(t, X) { return X > t.q ? t.sum[X] : X === t.q ? t.sum[X] - t.passed : 0; }

  moveHi(h) {
    const t = this.t;
    if (h > t.hiS) for (let j = t.hiS; j < h; j++) this.count(j, 1);
    else for (let j = h; j < t.hiS; j++) this.count(j, -1);
    this.work += Math.abs(h - t.hiS);
    t.hiS = h;
  }
}
