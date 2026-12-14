// Copies received lines from the database into the Hugging Face datasets and removes
// deleted ones again. Postgres is the place where a line is safe first; the datasets
// follow. Every step can be repeated: a run that stops half-way is picked up by the next.
import * as hub from './hub.js';
import { decrypt } from './util.js';

const TARGETS = {
  owner: { claim: 'owner_claim', synced: 'owner_synced_at', removed: 'owner_removed_at' },   // the collection dataset
  user: { claim: 'user_claim', synced: 'user_synced_at', removed: 'user_removed_at' },       // the writer's own dataset
};
export const ADD_BATCH = 6;     // lines per commit: keeps one run inside the CPU budget of a free Worker
export const DEL_BATCH = 80;
const CHECK_MAX = 12;       // after a failed removal: look at this many files one by one
const CLAIM_SECONDS = 90;       // an unfinished claim is free again after this

export const hfBase = (env) => (env.HF_BASE || 'https://huggingface.co').replace(/\/$/, '');
// The token for the collection dataset: HF_DATASET_TOKEN, or the name Hugging Face's own tools use.
const ownerToken = (env) => env.HF_DATASET_TOKEN || env.HUGGINGFACE_ACCESS_TOKEN || null;
export const ownerTarget = (env) => (env.HF_DATASET && ownerToken(env) ? { repo: env.HF_DATASET, token: ownerToken(env) } : null);
export const userDatasetName = (env) => env.USER_DATASET_NAME || 'handschrift-proben';

const idsJson = (rows) => JSON.stringify(rows.map((r) => r.id));
const IN_IDS = 'id IN (SELECT (json_array_elements_text($1::json))::uuid)';

function claim(db, c, userId, kind, limit) {
  const where = kind === 'add'
    ? `deleted_at IS NULL AND ${c.synced} IS NULL AND record IS NOT NULL`
    : `deleted_at IS NOT NULL AND ${c.synced} IS NOT NULL AND ${c.removed} IS NULL`;
  return db.query(
    `UPDATE lines SET ${c.claim} = now() WHERE id IN (
       SELECT id FROM lines WHERE user_id = $1 AND ${where}
         AND (${c.claim} IS NULL OR ${c.claim} < now() - make_interval(secs => ${CLAIM_SECONDS}))
       ORDER BY received_at LIMIT $2::int FOR UPDATE SKIP LOCKED)
     RETURNING id, path${kind === 'add' ? ', record' : ''}`, [userId, limit]);
}
const release = (db, c, rows) => (rows.length
  ? db.query(`UPDATE lines SET ${c.claim} = NULL WHERE ${IN_IDS}`, [idsJson(rows)]) : null);

const writerCard = (u) => JSON.stringify({
  schema: 'hwwriter/v1', writer_id: u.writer_id, key: u.id, first_name: u.first_name,
  sign_in: u.provider === 'hf' ? 'huggingface' : 'invitation', hf_user: u.provider === 'hf' ? u.username : null,
  consent_version: u.consent_version, consent_at: u.consent_at ? new Date(u.consent_at).toISOString() : null,
  created_at: new Date(u.created_at).toISOString(),
}, null, 2) + '\n';

const OWN_README = (u) => `---\nlicense: other\n---\n\n# Meine Schriftproben\n\n`
  + `Alle Zeilen, die ${u.first_name || 'ich'} in der Handschrift-App geschrieben hat, im Format \`hwline/v1\` `
  + `(Stiftspuren mit Zeit und Druck). Dieser Datensatz ist privat und gehört dir.\n`;

/** One target for one user. Returns {added, removed, error}. */
async function syncTarget(ctx, u, name, repo, token) {
  const { db, env } = ctx;
  const c = TARGETS[name];
  const base = hfBase(env);
  const out = { added: 0, removed: 0, error: null };

  const adds = await claim(db, c, u.id, 'add', ADD_BATCH);
  const files = adds.map((l) => ({ path: l.path, text: l.record }));
  const card = name === 'owner' && !u.deleted_at && !u.card_synced_at && (adds.length > 0 || u.has_synced);
  if (card) files.push({ path: `writers/${u.writer_id}.json`, text: writerCard(u) });
  if (files.length) {
    const what = adds.length ? `Add ${adds.length} line${adds.length === 1 ? '' : 's'} of ${u.writer_id}` : `Update writer ${u.writer_id}`;
    let r = await hub.commit(base, token, repo, what, files);
    if (!r.ok && r.kind === 'missing' && name === 'user') {
      const made = await hub.createDataset(base, token, userDatasetName(env));
      if (made.ok || made.kind === 'conflict') {
        r = await hub.commit(base, token, repo, what, files.concat({ path: 'README.md', text: OWN_README(u) }));
      } else r = made;
    }
    if (!r.ok) { await release(db, c, adds); out.error = r.kind; return out; }
    if (adds.length) await db.query(`UPDATE lines SET ${c.synced} = now(), ${c.claim} = NULL WHERE ${IN_IDS}`, [idsJson(adds)]);
    if (card) await db.query('UPDATE users SET card_synced_at = now() WHERE id = $1', [u.id]);
    if (name === 'user' && u.hf_dataset !== repo) await db.query('UPDATE users SET hf_dataset = $2 WHERE id = $1', [u.id, repo]);
    out.added = adds.length;
  }

  let dels = await claim(db, c, u.id, 'del', DEL_BATCH);
  const dropCard = name === 'owner' && u.deleted_at && u.card_synced_at;
  if (dels.length || dropCard) {
    const cardPath = dropCard ? [`writers/${u.writer_id}.json`] : [];
    const remove = (paths) => hub.commit(base, token, repo, `Remove ${paths.length} file${paths.length === 1 ? '' : 's'} of ${u.writer_id}`,
      paths.map((path) => ({ path, delete: true })));
    let r = await remove(dels.map((d) => d.path).concat(cardPath));
    if (!r.ok && (r.kind === 'other' || r.kind === 'missing')) {
      // Most likely one of the files is gone already (removed by hand in the dataset).
      // Look at a few of them and remove only what is still there; the rest waits for the next run.
      await release(db, c, dels.slice(CHECK_MAX));
      dels = dels.slice(0, CHECK_MAX);
      const there = [];
      let unknown = false;
      for (const p of dels.map((d) => d.path).concat(cardPath)) {
        const e = await hub.fileExists(base, token, repo, p);
        if (e === null) { unknown = true; break; }
        if (e) there.push(p);
      }
      if (!unknown) r = there.length ? await remove(there) : { ok: true };
    }
    if (!r.ok) { await release(db, c, dels); out.error = out.error || r.kind; return out; }
    if (dels.length) await db.query(`UPDATE lines SET ${c.removed} = now(), ${c.claim} = NULL WHERE ${IN_IDS}`, [idsJson(dels)]);
    if (dropCard) await db.query('UPDATE users SET card_synced_at = NULL WHERE id = $1', [u.id]);
    out.removed = dels.length;
  }
  return out;
}

/**
 * Bring one writer's lines up to date in both datasets. Never throws for a Hub problem:
 * the lines stay in the database and the next run tries again.
 */
export async function syncUser(ctx, userId) {
  const { db, env } = ctx;
  const [u] = await db.query(
    `SELECT u.*, EXISTS (SELECT 1 FROM lines l WHERE l.user_id = u.id AND l.owner_synced_at IS NOT NULL AND l.deleted_at IS NULL) AS has_synced
     FROM users u WHERE u.id = $1`, [userId]);
  if (!u || !u.writer_id) return { added: 0, removed: 0, errors: [] };
  const errors = [];
  let added = 0; let removed = 0;

  const owner = ownerTarget(env);
  if (owner) {
    const r = await syncTarget(ctx, u, 'owner', owner.repo, owner.token);
    added += r.added; removed += r.removed;
    if (r.error) errors.push(`owner:${r.error}`);
  }

  if (u.provider === 'hf' && u.hf_token_enc && env.TOKEN_KEY && !u.deleted_at
      && (!u.hf_token_exp || new Date(u.hf_token_exp) > new Date())) {
    const token = await decrypt(env.TOKEN_KEY, u.hf_token_enc);
    if (token) {
      const r = await syncTarget(ctx, u, 'user', `${u.username}/${userDatasetName(env)}`, token);
      if (r.error) errors.push(`user:${r.error}`);
      if (r.error === 'auth') await db.query('UPDATE users SET hf_token_enc = NULL, hf_token_exp = NULL WHERE id = $1', [u.id]);
    }
  }

  // A deleted line keeps nothing but its row once it is out of the collection dataset.
  await db.query(
    `UPDATE lines SET record = NULL WHERE user_id = $1 AND deleted_at IS NOT NULL AND record IS NOT NULL
       AND (owner_synced_at IS NULL OR owner_removed_at IS NOT NULL)`, [u.id]);

  if (u.deleted_at) {
    // A deleted account disappears completely once nothing of it is left in the dataset.
    const [left] = await db.query(
      `SELECT (SELECT count(*)::int FROM lines WHERE user_id = $1 AND owner_synced_at IS NOT NULL AND owner_removed_at IS NULL) AS n,
              (SELECT card_synced_at FROM users WHERE id = $1) AS card`, [u.id]);
    if (left && left.n === 0 && !left.card) {
      await db.query('DELETE FROM lines WHERE user_id = $1', [u.id]);
      await db.query('DELETE FROM users WHERE id = $1', [u.id]);
    }
  } else {
    const err = errors.join(',') || null;
    if (err !== u.sync_error) await db.query('UPDATE users SET sync_error = $2 WHERE id = $1', [u.id, err]);
  }
  return { added, removed, errors };
}

const PENDING = `(l.deleted_at IS NULL AND l.owner_synced_at IS NULL AND l.record IS NOT NULL)
  OR (l.deleted_at IS NOT NULL AND l.owner_synced_at IS NOT NULL AND l.owner_removed_at IS NULL)`;

/** Writers with something left to do for the collection dataset (oldest work first). */
export async function pendingUsers(db, limit) {
  const rows = await db.query(
    `SELECT id FROM (
       SELECT l.user_id AS id, min(l.received_at) AS t FROM lines l WHERE ${PENDING} GROUP BY l.user_id
       UNION ALL SELECT u.id, u.deleted_at FROM users u WHERE u.deleted_at IS NOT NULL
       UNION ALL SELECT u.id, u.created_at FROM users u WHERE u.deleted_at IS NULL AND u.writer_id IS NOT NULL AND u.card_synced_at IS NULL
         AND EXISTS (SELECT 1 FROM lines l WHERE l.user_id = u.id AND l.owner_synced_at IS NOT NULL AND l.deleted_at IS NULL)
     ) q GROUP BY id ORDER BY min(t) LIMIT $1::int`, [limit]);
  return rows.map((r) => r.id);
}

export async function pendingCount(db, userId = null) {
  const [r] = await db.query(
    `SELECT count(*)::int AS n FROM lines l WHERE (${PENDING}) AND ($1::text IS NULL OR l.user_id = $1)`, [userId]);
  return r.n;
}
