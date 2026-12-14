// Server-side check of one hwline/v1 record. The client is not trusted: everything that
// ends up in a path or in the database is checked here, and the writer fields are set by
// the server (see prepare()).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const PROMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const LIMITS = { strokes: 600, points: 80000, text: 600, bytes: 1500000 };

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Returns null when the record is acceptable, else a short reason. */
export function problem(r) {
  if (!isObj(r)) return 'not an object';
  if (r.schema !== 'hwline/v1') return 'schema';
  if (typeof r.id !== 'string' || !UUID.test(r.id)) return 'id';
  if (typeof r.session_id !== 'string' || !UUID.test(r.session_id)) return 'session_id';
  if (!isObj(r.prompt) || typeof r.prompt.id !== 'string' || !PROMPT_ID.test(r.prompt.id)) return 'prompt.id';
  if (typeof r.prompt.text !== 'string' || r.prompt.text.length > LIMITS.text) return 'prompt.text';
  if (typeof r.text !== 'string' || !r.text || r.text.length > LIMITS.text) return 'text';
  if (r.status !== 'accepted' && r.status !== 'flagged') return 'status';
  if (typeof r.created_at !== 'string' || Number.isNaN(Date.parse(r.created_at))) return 'created_at';
  if (!isObj(r.coord) || !isObj(r.time) || !isObj(r.app)) return 'coord/time/app';
  if (!Array.isArray(r.strokes) || !r.strokes.length || r.strokes.length > LIMITS.strokes) return 'strokes';
  let points = 0;
  for (const s of r.strokes) {
    if (!isObj(s) || !Array.isArray(s.x) || !s.x.length) return 'stroke';
    const n = s.x.length;
    for (const k of ['y', 't', 'p']) if (!Array.isArray(s[k]) || s[k].length !== n) return `stroke.${k}`;
    for (const k of ['tiltX', 'tiltY']) if (s[k] !== undefined && (!Array.isArray(s[k]) || s[k].length !== n)) return `stroke.${k}`;
    for (let i = 0; i < n; i++) if (!isNum(s.x[i]) || !isNum(s.y[i]) || !isNum(s.t[i]) || !isNum(s.p[i])) return 'stroke values';
    points += n;
    if (points > LIMITS.points) return 'too many points';
  }
  return null;
}

/**
 * The record as it is stored: writer_id and writer_name always come from the signed-in
 * account, never from the client. Returns {row fields, record text}.
 */
export function prepare(r, user) {
  r.writer_id = user.writer_id;
  r.writer_name = user.first_name;
  const points = r.strokes.reduce((n, s) => n + s.x.length, 0);
  return {
    id: r.id,
    path: `raw/v1/${user.writer_id}/${r.session_id}/${r.prompt.id}__${r.id}.json`,
    prompt_id: r.prompt.id,
    text: r.text.normalize('NFC'),
    status: r.status,
    n_strokes: r.strokes.length,
    n_points: points,
    written_at: new Date(Date.parse(r.created_at)).toISOString(),
    record: JSON.stringify(r),
  };
}
