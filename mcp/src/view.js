// The in-chat view (MCP Apps): one self-contained HTML page with the bridge inlined.
// It loads nothing from the network: pages and PDF bytes come through the host from the
// app-only tools, so the resource needs no CSP domains and no CORS.
import { readFileSync } from 'node:fs';

const dir = new URL('./view/', import.meta.url);
let html = null;

export const BRIDGE_SOURCE = () => readFileSync(new URL('bridge.js', dir), 'utf8');

export function viewHtml() {
  if (html === null) {
    const page = readFileSync(new URL('view.html', dir), 'utf8');
    html = page.replace('/*BRIDGE*/', () => BRIDGE_SOURCE());
  }
  return html;
}
