#!/usr/bin/env node
// Applies db/migrations/*.sql to the database in DATABASE_URL (Neon), over HTTPS.
//   DATABASE_URL=postgresql://... node tools/migrate.mjs
// Every statement is written so that running it again changes nothing.
import { readdirSync, readFileSync } from 'node:fs';
import { neon } from '@neondatabase/serverless';

const url = process.env.DATABASE_URL;
if (!url) { console.error('DATABASE_URL is not set'); process.exit(1); }
const sql = neon(url);
const dir = new URL('../db/migrations/', import.meta.url);
for (const file of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
  const text = readFileSync(new URL(file, dir), 'utf8').replace(/^\s*--.*$/gm, '');
  const statements = text.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean);
  for (const s of statements) await sql.query(s);
  console.log(`${file}: ${statements.length} statements`);
}
const tables = await sql.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1`);
console.log('tables:', tables.map((t) => t.table_name).join(', '));
