// A light SVG picture of one document page for the in-chat view: the paper, its ruling,
// the highlighter bands and the ink as polylines in the ink colours, in 0.1 mm units.
// It follows pdf.js pageContent() but leaves out what only print needs (the Füller's
// width steps, the pencil's tones and grain, the text layer): the PDF is the real page,
// this is its preview. Points closer than MIN_STEP to the last one drawn are skipped,
// which keeps a dense page well under 100 KB.
import { normalizeLook, lookColors, toPolylines, docWordXh, rulingColor } from '../vendor/generate/render.js';
import { inkColor, markerColor } from '../vendor/generate/decor.js';

const U = 10;                  // SVG units per mm
const MIN_STEP = 0.18;         // mm
const BOLD = { fineliner: 1.5, fueller: 1.4, bleistift: 1.3 };
const r = (v) => Math.round(v * U);

function pathOf(lines) {
  let d = '';
  for (const line of lines) {
    let [x0, y0] = [r(line[0][0]), r(line[0][1])];
    d += `M${x0} ${y0}`;
    if (line.length === 1) { d += 'l0 0'; continue; }
    let last = line[0], steps = '';
    for (let i = 1; i < line.length; i++) {
      const p = line[i];
      if (i < line.length - 1 && Math.hypot(p[0] - last[0], p[1] - last[1]) < MIN_STEP) continue;
      const x = r(p[0]), y = r(p[1]);
      const dx = x - x0, dy = y - y0;
      steps += `${dx < 0 ? dx : ` ${dx}`}${dy < 0 ? dy : ` ${dy}`}`;
      x0 = x; y0 = y; last = p;
    }
    d += steps ? `l${steps.trimStart()}` : 'l0 0';
  }
  return d;
}

/** SVG text of page `index` (0-based) of a laid-out document in look `look`. */
export function pageSvg(doc, index, look) {
  const l = normalizeLook(look);
  const colors = lookColors(l);
  const W = doc.page.width, H = doc.page.height, g = doc.geometry, page = doc.pages[index];
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W * U} ${H * U}" width="${W}mm" height="${H}mm">`,
    `<rect width="${W * U}" height="${H * U}" fill="${colors.paper}"/>`];
  const { ys, xs } = g.ruling;
  if (ys.length || xs.length) {
    const d = [...ys.map((y) => `M0 ${r(y)}H${W * U}`), ...xs.map((x) => `M${r(x)} 0V${H * U}`)].join('');
    out.push(`<path d="${d}" stroke="${rulingColor(doc, colors)}" stroke-width="${(g.ruling.width * U).toFixed(1)}" fill="none"/>`);
  }
  for (const band of page.bands || []) {
    const m = markerColor(band.color, colors.dark), p = band.points;
    let d = '';
    for (let i = 0; i < p.length; i += 2) d += `${i ? 'L' : 'M'}${r(p[i])} ${r(p[i + 1])}`;
    out.push(`<path d="${d}Z" fill="${m.color}" fill-opacity="${m.alpha}" style="mix-blend-mode:${m.blend.toLowerCase()}"/>`);
  }
  const xh = g.xh, base = l.pen === 'bleistift' ? colors.graphite : colors.ink;
  const groups = new Map();
  page.strokes.forEach((q, i) => {
    const st = page.styles && page.styles[i], key = st ? `${st.color || ''}|${st.bold ? 1 : 0}` : '|0';
    if (!groups.has(key)) groups.set(key, { color: inkColor(st && st.color, colors.dark, base), bold: !!(st && st.bold), lines: [] });
    for (const line of toPolylines(docWordXh(q, xh))) groups.get(key).lines.push(line.map(([x, y]) => [x * xh, y * xh]));
  });
  const opacity = l.pen === 'bleistift' ? ' stroke-opacity="0.85"' : '';
  for (const { color, bold, lines } of groups.values()) {
    const w = l.width * xh * (bold ? BOLD[l.pen] : 1) * U;
    out.push(`<path d="${pathOf(lines)}" stroke="${color}" stroke-width="${w.toFixed(2)}"${opacity} fill="none" stroke-linecap="round" stroke-linejoin="round"/>`);
  }
  out.push('</svg>');
  return out.join('');
}
