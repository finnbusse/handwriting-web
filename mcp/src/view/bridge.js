// The view's side of MCP Apps (io.modelcontextprotocol/ui): JSON-RPC 2.0 messages with
// the host over postMessage. Hand-written instead of the 540 KB ext-apps bundle; it
// covers what the view uses: ui/initialize, the host's notifications and requests,
// tools/call, ui/download-file, ui/open-link, ui/request-display-mode,
// ui/update-model-context and size changes. tests/view.test.mjs runs it against the
// real AppBridge from @modelcontextprotocol/ext-apps.
//
// A plain script (no import/export): view.js inlines it into the HTML page, and the test
// loads it with new Function().
/* eslint-disable no-unused-vars */
function createBridge(post, appInfo) {
  var nextId = 1;
  var pending = new Map();
  var handlers = {};

  function reply(id, result, error) {
    var msg = { jsonrpc: '2.0', id: id };
    if (error) msg.error = { code: error.code || -32603, message: String(error.message || error) };
    else msg.result = result || {};
    post(msg);
  }

  var bridge = {
    host: null,          // the ui/initialize result: { hostInfo, hostCapabilities, hostContext, ... }

    /** Handler for a host notification or request (a request's return value is its result). */
    on: function (method, fn) { handlers[method] = fn; },

    request: function (method, params, timeoutMs) {
      var id = nextId++;
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          pending.delete(id);
          reject(new Error('Zeitüberschreitung bei ' + method));
        }, timeoutMs || 30000);
        pending.set(id, { resolve: resolve, reject: reject, timer: timer });
        post({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
      });
    },

    notify: function (method, params) {
      post({ jsonrpc: '2.0', method: method, params: params || {} });
    },

    /** Every message from the host goes through here. */
    receive: function (msg) {
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
      if (msg.method === undefined) {
        var p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || 'Fehler'));
        else p.resolve(msg.result);
        return;
      }
      var fn = handlers[msg.method];
      if (msg.id === undefined) {
        if (fn) { try { fn(msg.params || {}); } catch (e) { /* a handler never breaks the bridge */ } }
        return;
      }
      if (!fn) {
        if (msg.method === 'ping') reply(msg.id, {});
        else reply(msg.id, null, { code: -32601, message: 'Method not found' });
        return;
      }
      Promise.resolve().then(function () { return fn(msg.params || {}); })
        .then(function (r) { reply(msg.id, r); }, function (e) { reply(msg.id, null, e); });
    },

    connect: function (appCapabilities) {
      return bridge.request('ui/initialize', {
        appInfo: appInfo, appCapabilities: appCapabilities || {}, protocolVersion: '2026-01-26',
      }).then(function (r) {
        bridge.host = r || {};
        bridge.notify('ui/notifications/initialized', {});
        return bridge.host;
      });
    },

    can: function (capability) {
      var caps = bridge.host && bridge.host.hostCapabilities;
      return !!(caps && caps[capability]);
    },

    callTool: function (name, args) {
      return bridge.request('tools/call', { name: name, arguments: args || {} }, 120000);
    },
  };
  return bridge;
}
