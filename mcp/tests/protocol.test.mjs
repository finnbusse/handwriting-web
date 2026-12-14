// The MCP surface through the real client over Streamable HTTP, in both protocol eras:
// handshake, instructions, the tool list with its metadata, the view resource, every
// tool, progress, and that no key ever appears in an answer or a log line.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { start, connect, textOf, pdfPages, linkOf, waitFor, needsModel, SECRET_WORD } from './helpers.mjs';
import { newId } from '../src/jobs.js';

const MODEL_TOOLS = ['handschrift_pdf', 'handschrift_status', 'handschrift_liste', 'handschrift_neu_schreiben', 'handschrift_formatierung'];
const APP_TOOLS = ['handschrift_ansicht_seite', 'handschrift_ansicht_pdf'];
const VIEW = 'ui://handschrift/view-v1.html';

let s;
const record = [];
before(async () => { s = await start({ HANDSCHRIFT_PUBLIC_URL: '' }); });
after(async () => {
  await s.close();
});

for (const era of ['legacy', 'auto']) {
  test(`${era}: handshake with instructions, the UI extension and every tool described`, async () => {
    const c = await connect(s.url, s.key, { era, record });
    const version = c.getNegotiatedProtocolVersion();
    assert.ok(era === 'auto' ? version === '2026-07-28' : version === '2025-11-25', version);
    const instructions = c.getInstructions();
    assert.ok(instructions.slice(0, 512).includes('handschrift_pdf'), 'the first 512 characters name the tool');
    assert.match(instructions, /Link/);
    assert.deepEqual(c.getServerCapabilities().extensions['io.modelcontextprotocol/ui'], { mimeTypes: ['text/html;profile=mcp-app'] });
    assert.equal(c.getServerVersion().name, 'handschrift');

    const { tools } = await c.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...MODEL_TOOLS, ...APP_TOOLS].sort());
    for (const t of tools) {
      assert.ok(t.title && t.description, t.name);
      const a = t.annotations;
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) assert.equal(typeof a[hint], 'boolean', `${t.name} ${hint}`);
      assert.equal(a.openWorldHint, false);
      assert.equal(a.destructiveHint, false);
      assert.ok(!(t._meta && t._meta.ui && t._meta.ui.domain), 'no ui.domain');
      if (MODEL_TOOLS.includes(t.name)) {
        assert.match(t.description, /Verwenden, wenn/, t.name);
        assert.match(t.description, /Nicht verwenden/, t.name);
      }
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ['handschrift_pdf', 'handschrift_neu_schreiben']) {
      assert.equal(byName[name]._meta.ui.resourceUri, VIEW);
      assert.equal(byName[name].annotations.readOnlyHint, false);
      assert.equal(byName[name].annotations.idempotentHint, false);
      assert.ok(byName[name].outputSchema);
    }
    for (const name of ['handschrift_status', 'handschrift_liste', 'handschrift_formatierung', ...APP_TOOLS]) {
      assert.equal(byName[name].annotations.readOnlyHint, true, name);
    }
    for (const name of ['handschrift_status', 'handschrift_liste']) assert.ok(byName[name].outputSchema, name);
    for (const name of APP_TOOLS) {
      assert.deepEqual(byName[name]._meta.ui.visibility, ['app']);
      assert.equal(byName[name]._meta.ui.resourceUri, undefined, 'app-only tools have no view of their own');
    }
    const input = byName.handschrift_pdf.inputSchema;
    assert.equal(input.additionalProperties, false);
    assert.deepEqual(input.required, ['text']);
    assert.deepEqual(input.properties.papier.enum, ['liniert', 'kariert', 'blanko']);
    assert.deepEqual(input.properties.tinte.enum, ['blueblack', 'black', 'blue']);
    assert.equal(input.properties.text.maxLength, 40000);
    assert.match(input.properties.text.description, /# Titel/);
    for (const name of ['handschrift_status', 'handschrift_neu_schreiben']) assert.equal(byName[name].inputSchema.additionalProperties, false);
    await c.close();
  });
}

test('/mcp/gen offers the writing subset only', async () => {
  const c = await connect(s.url, s.key, { path: '/mcp/gen', record });
  const { tools } = await c.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['handschrift_ansicht_pdf', 'handschrift_ansicht_seite', 'handschrift_neu_schreiben', 'handschrift_pdf', 'handschrift_status']);
  await c.close();
});

test('the view resource carries what Claude and ChatGPT need, and loads nothing from outside', async () => {
  const c = await connect(s.url, s.key, { record });
  const { resources } = await c.listResources();
  assert.ok(resources.some((r) => r.uri === VIEW && r.mimeType === 'text/html;profile=mcp-app'));
  const { contents } = await c.readResource({ uri: VIEW });
  const [item] = contents;
  assert.equal(item.mimeType, 'text/html;profile=mcp-app');
  assert.equal(item._meta.ui.prefersBorder, true);
  assert.equal(item._meta.ui.domain, undefined);
  assert.ok(item._meta['openai/widgetDescription']);
  assert.ok(!item._meta['openai/outputTemplate']);
  assert.match(item.text, /^<!doctype html>/);
  assert.ok(!/(src|href)\s*=\s*["']?https?:/i.test(item.text), 'no external scripts, styles or images');
  assert.ok(!/<a [^>]*download/i.test(item.text), 'downloads go through the host');
  assert.match(item.text, /ui\/initialize/);
  assert.match(item.text, /ui\/download-file/);
  assert.ok(item.text.length < 60_000, `${item.text.length} characters`);
  await c.close();
});

test('formatting help: format, characters, option values, limits and an example', async () => {
  const c = await connect(s.url, s.key, { record });
  const r = await c.callTool({ name: 'handschrift_formatierung', arguments: {} });
  const t = textOf(r);
  assert.equal(r.content.length, 1);
  for (const part of ['## Übersicht', '## Einstellungen', '| papier | liniert, kariert, blanko |', '## Grenzen', '40.000 Zeichen', '## Beispiel', 'Keine Emojis']) assert.ok(t.includes(part), part);
  const res = await c.readResource({ uri: 'handschrift://formatierung' });
  assert.equal(res.contents[0].text, t);
  await c.close();
});

test('status, list and rewrite of unknown documents answer in German, as errors where they fail', async () => {
  const c = await connect(s.url, s.key, { record });
  const st = await c.callTool({ name: 'handschrift_status', arguments: { document_id: newId() } });
  assert.equal(st.isError, true);
  assert.match(textOf(st), /gibt es nicht \(mehr\)/);
  const bad = await c.callTool({ name: 'handschrift_status', arguments: { document_id: '../x' } });
  assert.equal(bad.isError, true);
  const re = await c.callTool({ name: 'handschrift_neu_schreiben', arguments: { document_id: newId() } });
  assert.equal(re.isError, true);
  assert.match(textOf(re), /gibt es nicht \(mehr\)/);
  const page = await c.callTool({ name: 'handschrift_ansicht_seite', arguments: { document_id: newId(), seite: 1 } });
  assert.equal(page.isError, true);
  const missing = await c.callTool({ name: 'handschrift_pdf', arguments: {} });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /Es fehlt der Text/);
  const long = await c.callTool({ name: 'handschrift_pdf', arguments: { text: 'x'.repeat(40001) } });
  assert.equal(long.isError, true);
  assert.match(textOf(long), /zu lang/);
  await c.close();
});

test('a client without a key cannot connect, and learns nothing', async () => {
  await assert.rejects(connect(s.url, null), (e) => /401|nauthori/i.test(String(e && (e.message || e.code))));
  const bad = [];
  await assert.rejects(connect(s.url, 'ink_' + 'A'.repeat(36), { record: bad }));
  assert.ok(!bad.join('').includes('handschrift_pdf'));
});

test('write a PDF: progress, one text block with every fact, structured result, a working link', needsModel, async () => {
  const c = await connect(s.url, s.key, { record });
  const progress = [];
  const text = `# Kurzer Test\n\n- ${SECRET_WORD} schreiben\n- Liste mit **fett**\n\nEin Satz mit Emoji 😀 und Grad °.`;
  const t0 = performance.now();
  const r = await c.callTool({ name: 'handschrift_pdf', arguments: { text, papier: 'kariert', stift: 'Füller', seed: 7 } },
    { onprogress: (p) => progress.push(p), resetTimeoutOnProgress: true, timeout: 300_000 });
  const ms = Math.round(performance.now() - t0);
  assert.ok(!r.isError, textOf(r));
  assert.equal(r.content.length, 1);
  const t = textOf(r);
  const sc = r.structuredContent;
  assert.equal(sc.status, 'fertig');
  assert.equal(sc.titel, 'Kurzer Test');
  assert.equal(sc.seed, 7);
  assert.equal(sc.einstellungen.papier, 'kariert');
  assert.equal(sc.einstellungen.stift, 'fueller');
  assert.ok(sc.weggelassen.includes('😀'));
  assert.ok(t.includes(sc.link) && t.includes('Fertig') && t.includes('Weggelassen') && t.includes('seed 7'));
  assert.ok(progress.length >= 1, 'progress notifications arrived');
  assert.ok(progress.every((p) => typeof p.progress === 'number' && p.total === sc.stuecke));
  const res = await fetch(linkOf(t));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition'), /filename\*=UTF-8''Kurzer%20Test\.pdf/);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(pdfPages(bytes), sc.seiten);
  console.log(`one short document: ${ms} ms, ${sc.stuecke} pieces, ${sc.seiten} page(s), ${bytes.length} bytes`);

  const st = await c.callTool({ name: 'handschrift_status', arguments: { document_id: sc.document_id } });
  assert.equal(st.structuredContent.status, 'fertig');
  assert.equal(st.structuredContent.seiten, sc.seiten);
  assert.match(textOf(st), /fertig, 1 Seite/);

  const page = await c.callTool({ name: 'handschrift_ansicht_seite', arguments: { document_id: sc.document_id, seite: 1 } });
  assert.match(page.structuredContent.svg, /^<svg /);
  let b64 = '';
  for (let i = 0, n = 1; i < n; i++) {
    const part = await c.callTool({ name: 'handschrift_ansicht_pdf', arguments: { document_id: sc.document_id, teil: i } });
    n = part.structuredContent.teile;
    b64 += part.structuredContent.base64;
    assert.equal(part.structuredContent.dateiname, 'Kurzer Test.pdf');
  }
  assert.ok(Buffer.from(b64, 'base64').equals(bytes), 'the view gets exactly the PDF of the link');

  const again = await c.callTool({ name: 'handschrift_neu_schreiben', arguments: { document_id: sc.document_id } }, { timeout: 300_000 });
  assert.ok(!again.isError, textOf(again));
  assert.equal(again.structuredContent.quelle, sc.document_id);
  assert.notEqual(again.structuredContent.document_id, sc.document_id);
  assert.notEqual(again.structuredContent.seed, 7);
  assert.equal(again.structuredContent.einstellungen.stift, 'fueller', 'same settings');
  assert.match(textOf(again), /neu geschrieben aus/);

  const list = await c.callTool({ name: 'handschrift_liste', arguments: {} });
  const ids = list.structuredContent.dokumente.map((d) => d.document_id);
  assert.deepEqual(ids.slice(0, 2), [again.structuredContent.document_id, sc.document_id]);
  assert.ok(list.structuredContent.dokumente.every((d) => d.link && d.erstellt && d.ablauf));

  // another key of another account sees none of it
  await c.close();
});

test('a long document answers early with a link that fills; status follows it', needsModel, async () => {
  const t = await start({ HANDSCHRIFT_WAIT_SECONDS: '0' });
  try {
    const c = await connect(t.url, t.key, { record });
    const text = Array.from({ length: 12 }, (_, i) => `Absatz ${i + 1}: Die Fotosynthese wandelt Lichtenergie in chemische Energie um.`).join('\n\n');
    const r = await c.callTool({ name: 'handschrift_pdf', arguments: { text } });
    assert.ok(!r.isError, textOf(r));
    assert.equal(r.structuredContent.status, 'schreibt');
    assert.equal(r.structuredContent.seiten, null);
    assert.match(textOf(r), /nicht noch einmal aufrufen/);
    const waiting = await fetch(r.structuredContent.link);
    assert.equal(waiting.status, 200);
    assert.match(await waiting.text(), /http-equiv="refresh"/);
    const done = await waitFor(async () => {
      const st = await c.callTool({ name: 'handschrift_status', arguments: { document_id: r.structuredContent.document_id } });
      return st.structuredContent.status === 'fertig' ? st : null;
    }, { every: 500 });
    assert.ok(done.structuredContent.seiten >= 1);
    const pdf = await fetch(r.structuredContent.link);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(pdfPages(Buffer.from(await pdf.arrayBuffer())), done.structuredContent.seiten);
    await c.close();
  } finally { await t.close(); }
});

test('documents belong to their account', needsModel, async () => {
  const t = await start({}, { keys: [{ account: 'eins' }, { account: 'zwei' }] });
  try {
    const one = await connect(t.url, t.keys[0], { record });
    const two = await connect(t.url, t.keys[1], { record });
    const r = await one.callTool({ name: 'handschrift_pdf', arguments: { text: 'Nur für eins.' } });
    const id = r.structuredContent.document_id;
    assert.equal((await two.callTool({ name: 'handschrift_status', arguments: { document_id: id } })).isError, true);
    assert.equal((await two.callTool({ name: 'handschrift_neu_schreiben', arguments: { document_id: id } })).isError, true);
    assert.equal((await two.callTool({ name: 'handschrift_ansicht_pdf', arguments: { document_id: id } })).isError, true);
    assert.deepEqual((await two.callTool({ name: 'handschrift_liste', arguments: {} })).structuredContent.dokumente, []);
    await one.close(); await two.close();
  } finally { await t.close(); }
});

test('no key and no document text in any answer or log line', async () => {
  await new Promise((r) => setTimeout(r, 100));        // recorded bodies are read asynchronously
  const all = record.join('\n');
  assert.ok(record.length > 5);
  assert.ok(!all.includes(s.key), 'the key is in no answer');
  assert.ok(!s.logs().includes(s.key), 'the key is in no log line');
  assert.ok(!s.logs().includes(SECRET_WORD), 'the text is in no log line');
  assert.ok(!s.logs().includes('Bearer'));
});
