// The sheet beside the sign-in: rows of school ruling with warm-up loops that write themselves once.
// The loops come from the oscillation model of cursive writing (a steady drift to the right plus two
// coupled swings). They are nobody's handwriting and spell nothing.

const NS = 'http://www.w3.org/2000/svg';
const STEPS = 14;                 // points per swing
const X_HEIGHT = 16;              // ruling: x-height above the baseline, ascenders at 30, descenders at 16 below
const RISE = 0.62 / Math.tan(Math.PI / STEPS);   // height of one swing of amplitude 1

/** A small fixed-seed generator: the sheet looks the same on every visit. */
function seeded(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

/** One word: `shape` lists its swings (1 = small loop, 2 = tall loop, -1 = loop below the line). */
function word(x0, base, shape, rnd) {
  const pts = [];
  let x = x0; let y = base;
  const w = 2 * Math.PI / STEPS;
  const lean = -1.05 + (rnd() - 0.5) * 0.25;
  for (const h of shape) {
    const height = h === 2 ? 29 : h === -1 ? -15.5 : X_HEIGHT * (0.92 + rnd() * 0.12);
    const amp = height / RISE;
    const advance = 1.2 + rnd() * 0.3;
    for (let i = 0; i < STEPS; i++) {
      x += advance + 3.3 * Math.sin(i * w + lean) * (h === 2 ? 1.15 : 1);
      y -= amp * 0.62 * Math.sin(i * w);
      pts.push([x, y]);
    }
  }
  return pts;
}

function pathData(pts) {
  let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const mx = (pts[i][0] + pts[i + 1][0]) / 2; const my = (pts[i][1] + pts[i + 1][1]) / 2;
    d += `Q${pts[i][0].toFixed(1)} ${pts[i][1].toFixed(1)} ${mx.toFixed(1)} ${my.toFixed(1)}`;
  }
  return d;
}

const ROWS = [
  { base: 96, words: [[2, 1, 1, 2], [1, 1], [1, 2, 1, 1, -1], [2, 1, 1], [1, 1, 2, 1, 1]] },
  { base: 186, words: [[1, 1, 2, 2, 1], [1, -1, 1], [2, 1, 1, 1, 2, 1], [1, 1]] },
  { base: 276, words: [[2, 1, 1], [1, 2, 1, 1, -1, 1]] },
  { base: 366, words: [] },
];

const el = (name, attrs) => {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
};

/** Fills the given <svg viewBox="0 0 600 400"> once. */
export function drawDoor(svg) {
  if (!svg || svg.childElementCount) return;
  const rnd = seeded(7);
  const rules = el('g', { class: 'door-rules' });
  const ink = el('g', { class: 'door-strokes' });
  let t = 0.45;                                       // seconds until the pen sets down
  for (const row of ROWS) {
    rules.append(el('rect', { x: 0, y: row.base - X_HEIGHT, width: 600, height: X_HEIGHT }));
    for (const dy of [-30, -X_HEIGHT, 0, 16]) {
      rules.append(el('line', { x1: 0, x2: 600, y1: row.base + dy, y2: row.base + dy, class: dy === 0 || dy === -X_HEIGHT ? 'mid' : 'outer' }));
    }
    let x = 34;
    for (const shape of row.words) {
      const pts = word(x, row.base, shape, rnd);
      let len = 0;
      for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      const dur = len / 560;
      const p = el('path', { d: pathData(pts), pathLength: 1 });
      p.style.setProperty('--t', `${t.toFixed(2)}s`);
      p.style.setProperty('--d', `${dur.toFixed(2)}s`);
      ink.append(p);
      t += dur + 0.13;
      x = Math.max(...pts.map((q) => q[0])) + 24;
    }
    t += 0.22;
  }
  svg.append(rules, ink);
}
