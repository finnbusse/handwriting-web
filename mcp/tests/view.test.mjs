// The view's hand-written bridge against the real host side (AppBridge from
// @modelcontextprotocol/ext-apps), with the host's MCP client talking to this server:
// handshake, host context, tool input, tool calls forwarded to the server, downloads,
// links, size, model context, display mode and teardown.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import { start, connect, textOf } from './helpers.mjs';
import { BRIDGE_SOURCE, viewHtml } from '../src/view.js';
import { newId } from '../src/jobs.js';

const createBridge = new Function(`${BRIDGE_SOURCE()}\nreturn createBridge;`)();

let s, client;
before(async () => {
  s = await start({}, { model: false });
  client = await connect(s.url, s.key);
});
after(async () => {
  await client.close();
  await s.close();
});

/** A view bridge and an AppBridge joined by an in-memory message channel. */
async function pair(hostCapabilities, hostContext) {
  const host = new AppBridge(client, { name: 'test-host', version: '1.0.0' }, hostCapabilities, { hostContext });
  let view;
  const transport = {
    async start() {},
    async send(msg) { setImmediate(() => view.receive(structuredClone(msg))); },
    async close() { this.onclose && this.onclose(); },
  };
  view = createBridge((msg) => setImmediate(() => transport.onmessage && transport.onmessage(structuredClone(msg))), { name: 'handschrift-ansicht', version: '1.0.0' });
  const initialized = new Promise((resolve) => { host.oninitialized = resolve; });
  await host.connect(transport);
  const info = await view.connect({ availableDisplayModes: ['inline', 'fullscreen'] });
  await initialized;
  return { host, view, info };
}

test('handshake: the view gets host info, capabilities and context; the host learns the display modes', async () => {
  const { host, view, info } = await pair({ openLinks: {}, serverTools: {}, downloadFile: {} },
    { theme: 'dark', displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'], styles: { variables: { '--color-text-primary': '#eee' } } });
  assert.equal(info.hostInfo.name, 'test-host');
  assert.equal(info.hostContext.theme, 'dark');
  assert.ok(view.can('downloadFile') && view.can('openLinks'));
  assert.ok(!view.can('message'));
  assert.deepEqual(host.getAppCapabilities().availableDisplayModes, ['inline', 'fullscreen']);
  assert.equal(host.getAppVersion().name, 'handschrift-ansicht');
  await host.close();
});

test('notifications from the host reach the view: tool input, result, context changes', async () => {
  const { host, view } = await pair({ serverTools: {} }, { theme: 'light' });
  const seen = {};
  const got = (name) => new Promise((resolve) => view.on(name, (p) => { seen[name] = p; resolve(p); }));
  const input = got('ui/notifications/tool-input');
  await host.sendToolInput({ arguments: { text: '# Titel\n\nText' } });
  assert.equal((await input).arguments.text, '# Titel\n\nText');
  const result = got('ui/notifications/tool-result');
  await host.sendToolResult({ content: [{ type: 'text', text: 'Fertig' }], structuredContent: { document_id: 'x' } });
  assert.equal((await result).structuredContent.document_id, 'x');
  const ctx = got('ui/notifications/host-context-changed');
  host.setHostContext({ theme: 'dark' });
  assert.equal((await ctx).theme, 'dark');
  await host.close();
});

test('tool calls from the view go through the host to this server', async () => {
  const { host, view } = await pair({ serverTools: {} }, {});
  const st = await view.callTool('handschrift_status', { document_id: newId() });
  assert.equal(st.isError, true);
  assert.match(textOf(st), /gibt es nicht/);
  const page = await view.callTool('handschrift_ansicht_seite', { document_id: newId(), seite: 1 });
  assert.equal(page.isError, true, 'app-only tools are callable from the view');
  await host.close();
});

test('download, link, size, model context and display mode reach the host in its formats', async () => {
  const { host, view } = await pair({ openLinks: {}, downloadFile: {}, updateModelContext: { text: {} } }, { availableDisplayModes: ['inline', 'fullscreen'] });
  const calls = {};
  host.ondownloadfile = async (p) => { calls.download = p; return {}; };
  host.onopenlink = async (p) => { calls.link = p; return {}; };
  host.onupdatemodelcontext = async (p) => { calls.context = p; return {}; };
  host.onrequestdisplaymode = async (p) => { calls.mode = p; return { mode: p.mode }; };
  const sized = new Promise((resolve) => { host.onsizechange = resolve; });

  const blob = Buffer.from('%PDF-1.4 test').toString('base64');
  const d = await view.request('ui/download-file', { contents: [{ type: 'resource', resource: { uri: 'file:///Kurzer%20Test.pdf', mimeType: 'application/pdf', blob } }] }, 600000);
  assert.ok(!d.isError);
  assert.equal(calls.download.contents[0].resource.blob, blob);
  await view.request('ui/download-file', { contents: [{ type: 'resource_link', uri: 'https://handschrift.example/files/x', name: 'x.pdf', mimeType: 'application/pdf' }] });
  assert.equal(calls.download.contents[0].type, 'resource_link');
  await view.request('ui/open-link', { url: 'https://handschrift.example/files/x' });
  assert.equal(calls.link.url, 'https://handschrift.example/files/x');
  await view.request('ui/update-model-context', { content: [{ type: 'text', text: 'neu geschrieben' }] });
  assert.equal(calls.context.content[0].text, 'neu geschrieben');
  const mode = await view.request('ui/request-display-mode', { mode: 'fullscreen' });
  assert.equal(mode.mode, 'fullscreen');
  view.notify('ui/notifications/size-changed', { width: 640, height: 900 });
  assert.deepEqual(await sized, { width: 640, height: 900 });
  await host.close();
});

test('teardown: the host asks, the view answers; unknown requests get an error, not silence', async () => {
  const { host, view } = await pair({}, {});
  let tornDown = false;
  view.on('ui/resource-teardown', () => { tornDown = true; return {}; });
  await host.teardownResource({});
  assert.ok(tornDown);
  const replies = [];
  const lone = createBridge((m) => replies.push(m), { name: 'x', version: '1' });
  lone.receive({ jsonrpc: '2.0', id: 9, method: 'ui/unknown', params: {} });
  lone.receive({ jsonrpc: '2.0', id: 10, method: 'ping' });
  lone.receive('not json-rpc');
  await new Promise((r) => setImmediate(r));
  assert.equal(replies[0].error.code, -32601);
  assert.deepEqual(replies[1], { jsonrpc: '2.0', id: 10, result: {} });
  await host.close();
});

test('the page inlines this bridge and calls only tools the server has', () => {
  const html = viewHtml();
  assert.ok(html.includes(BRIDGE_SOURCE().trim().slice(0, 200)));
  const called = [...html.matchAll(/callTool\('([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(called)].sort(), ['handschrift_ansicht_pdf', 'handschrift_ansicht_seite', 'handschrift_neu_schreiben', 'handschrift_status']);
  assert.ok(!html.includes('/*BRIDGE*/'));
});
