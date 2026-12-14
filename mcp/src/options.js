// The tool's options: the schema the model sees (exact code values) and the tolerant
// reading of what models actually send (English words, umlauts, near numbers). An
// unknown value becomes the default plus a note in the answer; only a missing or
// oversized text is an error.
import { randomInt } from 'node:crypto';
import { TEXT_PARAM } from './texts.js';

export const PAPERS = ['liniert', 'kariert', 'blanko'];
export const SIZES = ['klein', 'mittel', 'gross'];
export const PENS = ['fineliner', 'fueller', 'bleistift'];
export const SCHEMES = { hell: 'dark_on_light', dunkel: 'light_on_dark' };
export const INKS = ['blueblack', 'black', 'blue'];
export const WIDTHS = [0.14, 0.19, 0.25, 0.32, 0.42];
export const FORMATS = ['auto', 'markdown', 'latex', 'text'];
export const DEFAULTS = Object.freeze({ papier: 'liniert', groesse: 'mittel', stift: 'fineliner', farbe: 'hell', tinte: 'blueblack', strichstaerke: 0.32, lesbarkeit: 0.4, format: 'auto' });
export const BIAS_RANGE = [0, 1.2];
const MAX_SEED = 4294967295;

// What assistants send instead of the code values, per option.
const SYNONYMS = {
  papier: { lined: 'liniert', ruled: 'liniert', linien: 'liniert', linie: 'liniert', grid: 'kariert', squared: 'kariert', karo: 'kariert', kariertes: 'kariert', blank: 'blanko', plain: 'blanko', leer: 'blanko' },
  farbe: { light: 'hell', white: 'hell', weiss: 'hell', dark: 'dunkel', black: 'dunkel', schwarz: 'dunkel' },
  groesse: { small: 'klein', medium: 'mittel', normal: 'mittel', large: 'gross', big: 'gross' },
  stift: { pen: 'fineliner', fine: 'fineliner', fountain: 'fueller', fountainpen: 'fueller', 'fountain pen': 'fueller', fuellfederhalter: 'fueller', fullfederhalter: 'fueller', pencil: 'bleistift' },
  tinte: { blauschwarz: 'blueblack', 'blue-black': 'blueblack', 'blue black': 'blueblack', navy: 'blueblack', schwarz: 'black', blau: 'blue', koenigsblau: 'blue', royal: 'blue', royalblue: 'blue' },
  format: { md: 'markdown', tex: 'latex', plaintext: 'text', plain: 'text', klartext: 'text' },
};

const fold = (v) => String(v).trim().toLowerCase().replace(/ü/g, 'ue').replace(/ö/g, 'oe').replace(/ä/g, 'ae').replace(/ß/g, 'ss');

export const INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: {
    text: { type: 'string', minLength: 1, maxLength: 40000, description: TEXT_PARAM },
    papier: { type: 'string', enum: PAPERS, default: DEFAULTS.papier, description: 'Papier: liniert (Linien alle 8 mm), kariert (5-mm-Karos), blanko (ohne Linien).' },
    groesse: { type: 'string', enum: SIZES, default: DEFAULTS.groesse, description: 'Schriftgröße im Verhältnis zur Zeile.' },
    stift: { type: 'string', enum: PENS, default: DEFAULTS.stift, description: 'Stift: fineliner (gleichmäßig), fueller (Füller, Strich schwillt an und ab), bleistift (grau, körnig).' },
    farbe: { type: 'string', enum: Object.keys(SCHEMES), default: DEFAULTS.farbe, description: 'Papierfarbe, nicht Schriftfarbe: hell = weißes Papier mit dunkler Schrift, dunkel = dunkles Papier mit heller Schrift. Für die Schriftfarbe: tinte.' },
    tinte: { type: 'string', enum: INKS, default: DEFAULTS.tinte, description: 'Schriftfarbe: blueblack (Blauschwarz), black (Schwarz), blue (Königsblau). Einzelne Wörter färbt [Text]{rot} im Text.' },
    strichstaerke: { type: 'number', enum: WIDTHS, default: DEFAULTS.strichstaerke, description: 'Strichstärke im Verhältnis zur Schrift: 0.14 sehr fein, 0.19 fein, 0.25 mittel, 0.32 normal, 0.42 kräftig.' },
    lesbarkeit: { type: 'number', minimum: BIAS_RANGE[0], maximum: BIAS_RANGE[1], default: DEFAULTS.lesbarkeit, description: 'Wie ordentlich geschrieben wird, 0 bis 1.2: höher = sauberer und gleichmäßiger, niedriger = lockerer. Standard 0.4 wie in der App.' },
    format: { type: 'string', enum: FORMATS, default: DEFAULTS.format, description: 'Wie text gelesen wird: auto (erkennt Markdown oder LaTeX), markdown, latex, text (alles wörtlich, keine Formatierung).' },
    seed: { type: 'integer', minimum: 0, maximum: MAX_SEED, description: 'Optional: Startwert des Zufalls. Derselbe Text mit demselben seed und denselben Angaben ergibt dieselben Seiten; ein anderer seed ein anderes Schriftbild. Ohne Angabe zufällig.' },
  },
};

export const OUTPUT_SCHEMA = {
  type: 'object',
  required: ['document_id', 'status', 'link', 'titel', 'stuecke', 'einstellungen', 'seed', 'modell'],
  properties: {
    document_id: { type: 'string', description: 'Kennung des Dokuments (für die Ansicht).' },
    status: { type: 'string', enum: ['fertig', 'schreibt'], description: 'fertig: das PDF liegt unter link. schreibt: link zeigt den Fortschritt und dann das PDF.' },
    seiten: { type: ['integer', 'null'], description: 'Seitenzahl des PDFs, solange es schreibt null.' },
    link: { type: 'string', description: 'HTTPS-Link zum PDF (oder zur Warteseite); 7 Tage gültig.' },
    titel: { type: 'string' },
    stuecke: { type: 'integer', description: 'Stücke (Wortgruppen), aus denen das Dokument geschrieben wird.' },
    einstellungen: {
      type: 'object',
      properties: {
        papier: { type: 'string' }, groesse: { type: 'string' }, stift: { type: 'string' }, farbe: { type: 'string' },
        tinte: { type: 'string' }, strichstaerke: { type: 'number' }, lesbarkeit: { type: 'number' }, format: { type: 'string' },
      },
    },
    seed: { type: 'integer' },
    modell: { type: 'string', description: 'Version des Handschrift-Modells.' },
    weggelassen: { type: 'array', items: { type: 'string' }, description: 'Zeichen, die die Handschrift nicht kann und die fehlen.' },
    hinweise: { type: 'array', items: { type: 'string' } },
    quelle: { type: ['string', 'null'], description: 'Bei handschrift_neu_schreiben: document_id des Dokuments, aus dem neu geschrieben wurde.' },
  },
};

function pick(name, value, allowed, notes) {
  if (value === undefined || value === null || value === '') return DEFAULTS[name];
  const v = SYNONYMS[name][fold(value)] ?? fold(value);
  if (allowed.includes(v)) return v;
  notes.push(`${name} „${String(value).slice(0, 20)}“ unbekannt, ${DEFAULTS[name]} verwendet`);
  return DEFAULTS[name];
}

/**
 * Tool arguments -> { text, options (the German names, effective), settings, look, format, notes }
 * or throws a Refused-like { message } for a missing or oversized text.
 */
export function readArguments(args, { maxChars = 40000, Refused = Error } = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const notes = [];
  if (typeof a.text !== 'string' || !a.text.trim()) {
    throw new Refused('Es fehlt der Text, der geschrieben werden soll (Parameter text, 1 bis 40.000 Zeichen).');
  }
  const length = [...a.text].length;
  if (length > maxChars) {
    const n = (x) => x.toLocaleString('de-DE');
    throw new Refused(`Der Text ist zu lang (${n(length)} Zeichen, höchstens ${n(maxChars)}). Bitte kürzen oder in mehreren Aufrufen schicken.`);
  }
  const known = new Set(Object.keys(INPUT_SCHEMA.properties));
  const unknown = Object.keys(a).filter((k) => !known.has(k));
  if (unknown.length) notes.push(`Unbekannte Angabe ${unknown.slice(0, 3).map((k) => `„${k.slice(0, 20)}“`).join(', ')} ignoriert`);
  const options = {
    papier: pick('papier', a.papier, PAPERS, notes),
    groesse: pick('groesse', a.groesse, SIZES, notes),
    stift: pick('stift', a.stift, PENS, notes),
    farbe: pick('farbe', a.farbe, Object.keys(SCHEMES), notes),
    tinte: pick('tinte', a.tinte, INKS, notes),
    format: pick('format', a.format, FORMATS, notes),
    strichstaerke: DEFAULTS.strichstaerke,
    lesbarkeit: DEFAULTS.lesbarkeit,
  };
  if (a.strichstaerke !== undefined && a.strichstaerke !== null) {
    const w = Number(a.strichstaerke);
    if (Number.isFinite(w) && w > 0 && w < 1) {
      options.strichstaerke = WIDTHS.reduce((best, x) => (Math.abs(x - w) < Math.abs(best - w) ? x : best), WIDTHS[0]);
      if (!WIDTHS.includes(w)) notes.push(`strichstaerke ${String(a.strichstaerke).slice(0, 10)} auf ${options.strichstaerke} gerundet`);
    } else notes.push(`strichstaerke „${String(a.strichstaerke).slice(0, 20)}“ unbekannt, ${DEFAULTS.strichstaerke} verwendet`);
  }
  if (a.lesbarkeit !== undefined && a.lesbarkeit !== null) {
    const b = Number(a.lesbarkeit);
    if (Number.isFinite(b)) {
      options.lesbarkeit = Math.round(Math.min(BIAS_RANGE[1], Math.max(BIAS_RANGE[0], b)) * 100) / 100;
      if (options.lesbarkeit !== b) notes.push(`lesbarkeit ${String(a.lesbarkeit).slice(0, 10)} liegt außerhalb von 0 bis 1.2, ${options.lesbarkeit} verwendet`);
    } else notes.push(`lesbarkeit „${String(a.lesbarkeit).slice(0, 20)}“ unbekannt, ${DEFAULTS.lesbarkeit} verwendet`);
  }
  let seed = Number.isInteger(a.seed) && a.seed >= 0 && a.seed <= MAX_SEED ? a.seed : null;
  if (seed === null && a.seed !== undefined && a.seed !== null) notes.push('seed ungültig (ganze Zahl von 0 bis 4294967295), zufällig gewählt');
  if (seed === null) seed = randomInt(0, 2 ** 32 - 1);
  const settings = { paper: options.papier, size: options.groesse, bias: options.lesbarkeit, seed };
  const look = { pen: options.stift, width: options.strichstaerke, scheme: SCHEMES[options.farbe], ink: options.tinte };
  return { text: a.text, options, settings, look, seed, notes };
}

/** The date {datum} writes: today in the user's time zone, as a local Date for markup.js. */
export function todayIn(timeZone, now = new Date()) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(now).map((p) => [p.type, p.value]));
    return new Date(Number(parts.year), Number(parts.month) - 1, Number(parts.day), 12);
  } catch {
    return now;
  }
}
