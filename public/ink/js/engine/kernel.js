// The network step in WebAssembly with SIMD: kernel.wasm, built from
// tools/wasm-kernel/hwsyn_kernel.c by tools/wasm-kernel/build.sh (float32 weights).
//
//   const kernel = await loadKernel(model);     // model: engine.js HandwritingModel
//   model.kernel = kernel;                       // model.begin() now computes with it
//
// The kernel takes its weights from the model already decoded (model.json +
// model.bin), repacked into its own memory once.  It computes what Run._forward
// computes in JavaScript (the layers, the window, the head before its activations);
// Run.step samples and decides for both.  A failure throws an Error whose .reason
// is one of 'simd', 'file', 'model', 'memory', 'check'.

export const KERNEL_URL = new URL('./kernel.wasm', import.meta.url);

const H = 400, G = 4 * H, K = 10, M = 20, NOUT = 6 * M + 1;

const fail = (reason, message) => Object.assign(new Error(message), { reason });

/** WebAssembly with SIMD: validates a module whose one function is i32.const 0; i8x16.splat; i8x16.popcnt. */
export function simdSupported() {
  try {
    return typeof WebAssembly === 'object' && WebAssembly.validate(new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  } catch (_) { return false; }
}

/** The compiled kernel (one fetch per worker; the file is 10 KB, its memory 14.8 MB). */
export async function compileKernel(source = KERNEL_URL) {
  if (!simdSupported()) throw fail('simd', 'no WebAssembly SIMD');
  if (source instanceof WebAssembly.Module) return source;
  let bytes = source;
  if (!(bytes instanceof ArrayBuffer || ArrayBuffer.isView(bytes))) {
    try {
      const res = await fetch(source);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      bytes = await res.arrayBuffer();
    } catch (e) { throw fail('file', `kernel.wasm: ${e.message || e}`); }
  }
  try { return await WebAssembly.compile(bytes); } catch (e) { throw fail('file', `kernel.wasm: ${e.message || e}`); }
}

export async function loadKernel(model, source = KERNEL_URL) {
  if (model.H !== H || model.K !== K || model.M !== M) throw fail('model', 'the kernel is built for 400 units, 10 window and 20 mixture components');
  const module = await compileKernel(source);
  let ex;
  // A RangeError or RuntimeError here is the 14.8 MB memory the device would not give.
  try { ex = (await WebAssembly.instantiate(module, {})).exports; } catch (e) {
    throw fail(e instanceof RangeError || e instanceof WebAssembly.RuntimeError ? 'memory' : 'file', `kernel.wasm: ${e.message || e}`);
  }
  const V = model.V, info = ex.hw_init(V);
  if (!info) throw fail(V > 256 ? 'model' : 'memory', `hw_init(${V}) failed`);
  const mem = ex.memory.buffer;           // allocated once in hw_init: the views below stay valid
  const t = new Uint32Array(mem, info, 29);
  if (t[0] !== 0 || t[1] !== V) throw fail('file', 'kernel.wasm is not the float32 build');
  const [, , pR1, pR2, pR3, pD1, pD2, pD3, , , , pB1, pB2, pB3, pP1, pP2, pP3, pWW, pWB, pWM, pBM, pText, , pPhi, pKappa, pState, UMAX, , pY] = t;
  const w = model.w;
  const put = (ptr, parts) => { let o = ptr; for (const a of parts) { new Float32Array(mem, o, a.length).set(a); o += 4 * a.length; } };
  const rows = (W, r0, n) => W.subarray(r0 * G, (r0 + n) * G);
  // lstm1.W_xh rows [x(3) | window(V) | h1(H)]; lstm2/3 [x(3) | below(H) | window(V) | own(H)].
  // The kernel keeps x and window rows apart (sparse window) from the dense h rows.
  const W1 = w['lstm1.W_xh'];
  put(pR1, [rows(W1, 0, 3 + V)]);
  put(pD1, [rows(W1, 3 + V, H)]);
  for (const [p, pR, pD] of [['lstm2', pR2, pD2], ['lstm3', pR3, pD3]]) {
    const W = w[`${p}.W_xh`];
    put(pR, [rows(W, 0, 3), rows(W, 3 + H, V)]);
    put(pD, [rows(W, 3, H), rows(W, 3 + H + V, H)]);
  }
  for (const [p, pB, pP] of [['lstm1', pB1, pP1], ['lstm2', pB2, pP2], ['lstm3', pB3, pP3]]) {
    put(pB, [w[`${p}.b_i`], w[`${p}.b_f`], w[`${p}.b_c`], w[`${p}.b_o`]]);
    put(pP, [w[`${p}.W_ci`], w[`${p}.W_cf`], w[`${p}.W_co`]]);
  }
  put(pWW, ['alpha', 'beta', 'k'].map((k) => w[`window.${k}.weight`]));
  put(pWB, ['alpha', 'beta', 'k'].map((k) => w[`window.${k}.bias`]));
  const heads = ['pi', 'mu', 'sd', 'ro', 'eos'];
  put(pWM, heads.map((k) => w[`mixture.${k}.weight`]));
  put(pBM, heads.map((k) => w[`mixture.${k}.bias`]));

  const f32 = (ptr, n) => new Float32Array(mem, ptr, n);
  const text = new Int32Array(mem, pText, UMAX);
  const st = { h1: f32(pState, H), h2: f32(pState + 4 * H, H), h3: f32(pState + 8 * H, H),
               c1: f32(pState + 12 * H, H), c2: f32(pState + 16 * H, H), c3: f32(pState + 20 * H, H),
               kappa: f32(pKappa, K), head: f32(pY, NOUT) };
  let owner = null;          // the kernel holds the state of one run: the latest started
  return {
    bytes: mem.byteLength,
    fits: (U) => U <= UMAX,
    /** A new run: the text in, the state cleared, the run's arrays pointed at the kernel's. */
    start(run) {
      owner = run;
      text.set(run.tokens);
      ex.hw_set_text(run.U, 0);
      Object.assign(run, st, { phi: f32(pPhi, run.U) });
    },
    forward(run) {
      if (run !== owner) throw new Error('the kernel has started another run since');
      ex.hw_step(run.x[0], run.x[1], run.x[2], run.bias);
    },
  };
}

// A few steps of a fixed text with both computations, the same draws: the kernel's
// pen offsets have to agree with JavaScript's to rounding.  On the test model and a
// trained model they differ by 3.6e-6 and 1.6e-6 over these 12 steps (78-159 ms in
// Node); a kernel that computes something else is off by 0.1 or more.
const CHECK_STEPS = 12, CHECK_LIMIT = 1e-3;

/** Throws (reason 'check') unless `kernel` computes what the JavaScript engine computes. */
export function checkKernel(model, kernel) {
  const draws = [];
  for (let i = 0; i < CHECK_STEPS; i++) draws.push([(i * 0.37) % 1, Math.sin(i), Math.cos(3 * i), (i * 0.61) % 1]);
  const text = [...model.charset].slice(0, 8).join('');
  const out = [];
  for (const k of [null, kernel]) {
    const run = model.begin(text, { bias: 0.8, kernel: k });
    for (const d of draws) run.step(...d);
    out.push(run.offsets);
  }
  let worst = 0;
  for (let i = 0; i < out[0].length; i++) worst = Math.max(worst, Math.abs(out[0][i] - out[1][i]));
  if (!(worst <= CHECK_LIMIT) || out[0].length !== out[1].length) throw fail('check', `kernel differs from JavaScript by ${worst}`);
  return worst;
}
