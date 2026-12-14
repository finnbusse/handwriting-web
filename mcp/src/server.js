// The MCP surface: one server per request (stateless, both protocol eras), built by
// buildServer() for the account the request authenticated as.
//
//   /mcp       handschrift_pdf, handschrift_status, handschrift_liste,
//              handschrift_neu_schreiben, handschrift_formatierung, the view's helpers
//   /mcp/gen   the writing subset: handschrift_pdf, handschrift_status,
//              handschrift_neu_schreiben and the view's helpers
//
// The tool list of an endpoint is the same for every connection (never branches on the
// client's capabilities); hosts without MCP Apps ignore the view and read the text.
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE, EXTENSION_ID } from '@modelcontextprotocol/ext-apps/server';
import { CHEAT_SHEET } from '../vendor/generate/markup.js';
import { AI_PROMPT_EXAMPLE } from '../vendor/generate/ai-prompt.js';
import { INSTRUCTIONS, SERVER_TITLE, SERVER_DESCRIPTION, PDF_TOOL, STATUS_TOOL, LIST_TOOL, REWRITE_TOOL, FORMAT_TOOL, VIEW_TOOLS, VIEW_URI, GUIDE_URI, FORMAT_GUIDE } from './texts.js';
import { INPUT_SCHEMA, OUTPUT_SCHEMA } from './options.js';
import { viewHtml } from './view.js';

export const VERSION = '1.0.0';
const ID = { type: 'string', pattern: '^[A-Za-z0-9_-]{22}$', description: 'document_id aus dem Ergebnis von handschrift_pdf (22 Zeichen)' };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const APP_ONLY = { ui: { visibility: ['app'] } };

/**
 * A schema that advertises `json` but lets every value through: the tool reads its
 * arguments itself (options.js), so that English words and near values still work and
 * a wrong value gets a German note instead of a validation error.
 */
const tolerant = (json) => ({ '~standard': { version: 1, vendor: 'handschrift', jsonSchema: { input: () => json, output: () => json }, validate: (value) => ({ value }) } });

const text = (t) => [{ type: 'text', text: t }];

/** The user's time zone, when the host sends one (ChatGPT: openai/userLocation). */
function timeZoneOf(meta) {
  const tz = meta && meta['openai/userLocation'] && meta['openai/userLocation'].timezone;
  if (typeof tz !== 'string' || tz.length > 64) return null;
  try { new Intl.DateTimeFormat('de-DE', { timeZone: tz }); return tz; } catch { return null; }
}

function optionTable() {
  return Object.entries(INPUT_SCHEMA.properties).filter(([k]) => k !== 'text').map(([k, p]) => {
    const values = p.enum ? p.enum.join(', ') : p.type === 'number' ? `${p.minimum} bis ${p.maximum}` : `${p.minimum} bis ${p.maximum}`;
    return `| ${k} | ${values} | ${p.default ?? 'zufällig'} | ${p.description.replace(/\|/g, '/')} |`;
  }).join('\n');
}

function formatGuide(cfg) {
  const rows = CHEAT_SHEET.map((r) => `| \`${r.schreiben.replace(/\|/g, '\\|')}\` | ${r.ergebnis.replace(/\|/g, '\\|')} |`).join('\n');
  const n = (x) => x.toLocaleString('de-DE');
  return `# Formatierung für die Handschrift

${FORMAT_GUIDE}

## Übersicht

| Schreiben | Ergebnis |
|---|---|
${rows}

## Einstellungen von handschrift_pdf

| Angabe | Werte | Standard | Bedeutung |
|---|---|---|---|
${optionTable()}

## Grenzen

- Höchstens ${n(cfg.maxChars)} Zeichen pro Aufruf; ein Aufruf darf viele Seiten ergeben.
- Höchstens ${cfg.budget} Dokumente pro Stunde und Schlüssel; es wird immer nur ein Dokument gleichzeitig geschrieben, höchstens ${cfg.queue} warten.
- Ein Dokument darf höchstens ${cfg.maxMinutes} Minuten brauchen (etwa 1 Sekunde pro Zeile).
- PDFs bleiben ${cfg.keepDays} Tage unter ihrem Link abrufbar.

## Beispiel

\`\`\`text
${AI_PROMPT_EXAMPLE}
\`\`\`
`;
}

const STATUS_SCHEMA = {
  type: 'object',
  required: ['document_id', 'status', 'link', 'titel'],
  properties: {
    document_id: { type: 'string' },
    status: { type: 'string', enum: ['wartet', 'schreibt', 'fertig', 'fehler'], description: 'wartet: andere Texte davor; schreibt: in Arbeit; fertig: PDF unter link; fehler: siehe fehler.' },
    link: { type: 'string' }, titel: { type: 'string' },
    seiten: { type: ['integer', 'null'] },
    stuecke: { type: 'integer' }, fertige_stuecke: { type: 'integer' },
    platz: { type: 'integer', description: 'Platz in der Warteschlange, 0 wenn nicht wartend.' },
    phase: { type: ['string', 'null'] }, fehler: { type: ['string', 'null'] },
    einstellungen: { type: 'object' }, seed: { type: ['integer', 'null'] }, modell: { type: ['string', 'null'] },
    weggelassen: { type: 'array', items: { type: 'string' } }, hinweise: { type: 'array', items: { type: 'string' } },
    ablauf: { type: 'string', description: 'Bis wann das PDF abrufbar ist (ISO 8601).' },
  },
};

const LIST_SCHEMA = {
  type: 'object',
  required: ['dokumente'],
  properties: {
    dokumente: {
      type: 'array',
      items: {
        type: 'object',
        required: ['document_id', 'status', 'titel', 'link'],
        properties: {
          document_id: { type: 'string' }, status: { type: 'string', enum: ['wartet', 'schreibt', 'fertig', 'fehler'] },
          titel: { type: 'string' }, seiten: { type: ['integer', 'null'] }, link: { type: 'string' },
          erstellt: { type: 'string' }, ablauf: { type: 'string' },
        },
      },
    },
  },
};

const dayOf = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;

/**
 * service: Service; principal: { keyId, account, settings }; endpoint: 'all' | 'gen';
 * base: the links' base URL.
 */
export function buildServer({ service, principal, endpoint = 'all', base }) {
  const server = new McpServer({
    name: 'handschrift', version: VERSION, title: SERVER_TITLE, description: SERVER_DESCRIPTION,
    websiteUrl: service.cfg.publicUrl || undefined,
  }, {
    instructions: INSTRUCTIONS,
    extensions: [{ id: EXTENSION_ID, setup: (ctx) => ctx.capability({ mimeTypes: [RESOURCE_MIME_TYPE] }) }],
    logger: { error: () => {}, warn: () => {}, info: () => {}, debug: () => {}, log: () => {} },
  });

  const writeContext = (ctx) => {
    const token = ctx.mcpReq._meta && ctx.mcpReq._meta.progressToken;
    let last = 0;
    const onProgress = token === undefined ? null : (job) => {
      const now = Date.now();
      if (now - last < 500 && job.done < job.total) return;
      last = now;
      const message = job.state === 'queued' ? 'Wartet auf die Texte davor' : job.state === 'writing' ? `Schreibt … ${job.done} von ${job.total} Stücken` : 'Setzt die Seiten';
      ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken: token, progress: job.done, total: job.total, message } }).catch(() => {});
    };
    return { base, timeZone: timeZoneOf(ctx.mcpReq._meta), signal: ctx.mcpReq.signal, onProgress };
  };
  const result = (r) => (r.isError ? { content: text(r.text), isError: true } : { content: text(r.text), structuredContent: r.structured });

  registerAppTool(server, PDF_TOOL.name, {
    title: PDF_TOOL.title,
    description: PDF_TOOL.description,
    inputSchema: tolerant(INPUT_SCHEMA),
    outputSchema: fromJsonSchema(OUTPUT_SCHEMA),
    annotations: WRITES,
    _meta: {
      ui: { resourceUri: VIEW_URI },
      'openai/toolInvocation/invoking': 'Schreibe von Hand …',
      'openai/toolInvocation/invoked': 'Handschrift fertig',
    },
  }, async (args, ctx) => result(await service.write(principal, args, writeContext(ctx))));

  // Model-facing and used by the view's "Nochmal" button.
  registerAppTool(server, REWRITE_TOOL.name, {
    title: REWRITE_TOOL.title,
    description: REWRITE_TOOL.description,
    inputSchema: fromJsonSchema({ type: 'object', additionalProperties: false, required: ['document_id'], properties: {
      document_id: ID,
      seed: { type: 'integer', minimum: 0, maximum: 4294967295, description: 'Optional: der neue Startwert des Zufalls; ohne Angabe zufällig.' },
    } }),
    outputSchema: fromJsonSchema(OUTPUT_SCHEMA),
    annotations: WRITES,
    _meta: {
      ui: { resourceUri: VIEW_URI },
      'openai/toolInvocation/invoking': 'Schreibe neu …',
      'openai/toolInvocation/invoked': 'Neu geschrieben',
    },
  }, async ({ document_id, seed }, ctx) => result(await service.rewrite(principal, document_id, seed, writeContext(ctx))));

  // Model-facing, and the view polls it while a document is being written.
  server.registerTool(STATUS_TOOL.name, {
    title: STATUS_TOOL.title, description: STATUS_TOOL.description,
    inputSchema: fromJsonSchema({ type: 'object', additionalProperties: false, required: ['document_id'], properties: { document_id: ID } }),
    outputSchema: fromJsonSchema(STATUS_SCHEMA),
    annotations: READ_ONLY,
  }, async ({ document_id }) => {
    const s = service.status(principal, document_id, base);
    if (s.status === 'unbekannt') return { content: text(s.text), isError: true };
    const { text: t, ...structured } = s;
    return { content: text(t), structuredContent: structured };
  });

  if (endpoint === 'all') {
    server.registerTool(LIST_TOOL.name, {
      title: LIST_TOOL.title, description: LIST_TOOL.description,
      inputSchema: fromJsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
      outputSchema: fromJsonSchema(LIST_SCHEMA),
      annotations: READ_ONLY,
    }, async () => {
      const docs = service.list(principal, base);
      const lines = docs.length
        ? [`${docs.length === 1 ? 'Ein Dokument' : `${docs.length} Dokumente`} (neueste zuerst):`,
          ...docs.map((d) => `- „${d.titel}“ (${d.document_id}): ${d.status}${d.seiten ? `, ${d.seiten} ${d.seiten === 1 ? 'Seite' : 'Seiten'}` : ''}, erstellt ${dayOf(d.erstellt)}, abrufbar bis ${dayOf(d.ablauf)}: ${d.link}`)]
        : [`Mit diesem Schlüssel wurde in den letzten ${service.cfg.keepDays} Tagen nichts geschrieben.`];
      return { content: text(lines.join('\n')), structuredContent: { dokumente: docs } };
    });

    server.registerTool(FORMAT_TOOL.name, {
      title: FORMAT_TOOL.title,
      description: FORMAT_TOOL.description,
      inputSchema: fromJsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
      annotations: READ_ONLY,
    }, async () => ({ content: text(formatGuide(service.cfg)) }));
    server.registerResource('Formatierung', GUIDE_URI, {
      title: 'Formatierung für die Handschrift', description: 'Was handschrift_pdf an Formatierung versteht, mit Einstellungen, Grenzen und Beispiel.', mimeType: 'text/markdown',
    }, async () => ({ contents: [{ uri: GUIDE_URI, mimeType: 'text/markdown', text: formatGuide(service.cfg) }] }));
  }

  // The view's helpers: called by the view through the host, never shown to the model.
  server.registerTool(VIEW_TOOLS.page.name, {
    title: VIEW_TOOLS.page.title, description: VIEW_TOOLS.page.description,
    inputSchema: fromJsonSchema({ type: 'object', additionalProperties: false, required: ['document_id', 'seite'], properties: {
      document_id: ID, seite: { type: 'integer', minimum: 1, maximum: 1000 }, teil: { type: 'integer', minimum: 0, maximum: 1000, default: 0 },
    } }),
    outputSchema: fromJsonSchema({ type: 'object', required: ['document_id', 'seite', 'teil', 'teile', 'svg'], properties: {
      document_id: { type: 'string' }, seite: { type: 'integer' }, seiten: { type: ['integer', 'null'] },
      teil: { type: 'integer' }, teile: { type: 'integer' }, svg: { type: 'string', description: 'Teil des SVG-Bildes der Seite' },
    } }),
    annotations: READ_ONLY, _meta: APP_ONLY,
  }, async ({ document_id, seite, teil = 0 }) => {
    const p = await service.page(principal, document_id, seite, teil);
    if (!p) return { content: text('Diese Seite gibt es nicht (mehr).'), isError: true };
    return { content: text(`Seite ${p.seite} von ${p.seiten}, Teil ${p.teil + 1} von ${p.teile}.`), structuredContent: p };
  });

  server.registerTool(VIEW_TOOLS.pdf.name, {
    title: VIEW_TOOLS.pdf.title, description: VIEW_TOOLS.pdf.description,
    inputSchema: fromJsonSchema({ type: 'object', additionalProperties: false, required: ['document_id'], properties: {
      document_id: ID, teil: { type: 'integer', minimum: 0, maximum: 100000, default: 0 },
    } }),
    outputSchema: fromJsonSchema({ type: 'object', required: ['document_id', 'teil', 'teile', 'bytes', 'dateiname', 'base64'], properties: {
      document_id: { type: 'string' }, teil: { type: 'integer' }, teile: { type: 'integer' }, bytes: { type: 'integer' },
      dateiname: { type: 'string' }, base64: { type: 'string', description: 'Teil der PDF-Bytes (Base64)' },
    } }),
    annotations: READ_ONLY, _meta: APP_ONLY,
  }, async ({ document_id, teil = 0 }) => {
    const p = await service.pdf(principal, document_id, teil);
    if (!p) return { content: text('Dieses PDF gibt es nicht (mehr).'), isError: true };
    return { content: text(`PDF-Teil ${p.teil + 1} von ${p.teile}.`), structuredContent: p };
  });

  registerAppResource(server, 'Handschrift-Ansicht', VIEW_URI, {
    title: 'Handschrift-Ansicht', description: 'Zeigt die geschriebenen Seiten im Chat, mit Download des PDFs.',
  }, async () => ({
    contents: [{
      uri: VIEW_URI, mimeType: RESOURCE_MIME_TYPE, text: viewHtml(),
      _meta: { ui: { prefersBorder: true }, 'openai/widgetDescription': 'Zeigt die handgeschriebenen Seiten mit Fortschritt und PDF-Download.' },
    }],
  }));

  return server;
}
