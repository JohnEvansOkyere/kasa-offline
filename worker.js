// Runs tinyasr (speech recognition) and tinylid (language detection) from one WebAssembly module.
// The thread pool follows the tinyasr web demo (https://github.com/dkaraush/tinyasr, GPL-3.0).
importScripts("models.js");

const SR = 16000, CACHE = "tinyasr-7a22af6";
const BUNDLED = ["en-ru-uk.tzf", "silero_vad.onnx", "tinypar.tpar", "tinylid.bin"];   // shipped with the phone app
const LIVE_BEAM = 1, FILE_BEAM = 4;
let x = null, MEM, H = 0, ctl, runTask;   // exports, memory, helper threads
let vad, para, lid = 0;
const packs = {};                          // pack -> promise of its pointer
const using = new Map();                   // pointer -> recordings that need it; others may be dropped
const KEEP = 4;                            // packs kept in memory (about 50 MB each)
let job = 0;                               // newer jobs cancel older ones

const post = (type, data = {}) => postMessage({ type, job, ...data });
const mem = () => new Uint8Array(MEM.buffer);

// ------------------------------------------------------------------ memory
function str(p) {
  if (!p) return null;
  const m = mem(); let e = p; while (m[e]) e++;
  return new TextDecoder().decode(m.slice(p, e));
}
function put(b) { const p = x.tinyasr_alloc(b.length); mem().set(b, p); return [p, b.length]; }
const cstr = (s) => put(new TextEncoder().encode(s + "\0"));
const free = ([p, n]) => x.tinyasr_dealloc(p, n);
function withPcm(a, f) {
  const p = x.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }
}
// f(err, 512) returns a pointer, or 0 with the reason in err
function checked(f, what) {
  const err = x.tinyasr_alloc(512); mem()[err] = 0;
  const p = f(err, 512), e = str(err);
  x.tinyasr_dealloc(err, 512);
  if (!p) throw new Error(e || what);
  return p;
}

// --------------------------------------------------------------- downloads
async function download(name, onBytes) {
  const url = (BUNDLED.includes(name) ? new URL("models/", location.href).href : HUB) + name + ".gz";
  let cache = null;
  try { cache = await caches.open(CACHE); } catch {}
  let gz = null;
  try { const hit = await cache?.match(url); if (hit) gz = await hit.arrayBuffer(); } catch {}
  if (!gz) {
    const blob = new Blob(await fetchAll(url, onBytes));
    gz = await blob.arrayBuffer();
    try { await cache?.put(url, new Response(blob)); } catch {}
  }
  const b = new Uint8Array(gz);
  if (b[0] !== 0x1f || b[1] !== 0x8b) return b;
  try { return new Uint8Array(await new Response(new Blob([gz]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer()); }
  catch { await cache?.delete(url); throw new Error("The download was damaged. Please try again."); }
}
// A connection that breaks or goes quiet is picked up where it stopped.
const QUIET = 12000, TRIES = 5;
async function fetchAll(url, onBytes) {
  let parts = [], got = 0, total = 0, resume = true;
  for (let tries = 0; ;) {
    const stop = new AbortController();
    let timer = 0;
    const alive = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(), QUIET); };
    const before = got;
    let answered = false;
    try {
      alive();
      const r = await fetch(url, { signal: stop.signal, headers: got ? { Range: `bytes=${got}-` } : {} });
      if (!r.ok) throw new Error("status " + r.status);
      answered = true;
      if (got && r.status !== 206) { parts = []; got = 0; }
      if (!got) total = +r.headers.get("content-length") || 0;
      for (const rd = r.body.getReader(); ;) {
        alive();
        const { done, value } = await rd.read();
        if (done) break;
        parts.push(value); got += value.length;
        onBytes?.(got, total);
      }
      if (got >= total) return parts;
    } catch {
      if (before && !answered) { if (!resume) { parts = []; got = 0; } resume = !resume; }   // resuming may not be possible
    } finally { clearTimeout(timer); }
    tries = got > before ? 1 : tries + 1;
    if (tries >= TRIES) throw new Error("The download failed. Check your connection and try again.");
    await new Promise((ok) => setTimeout(ok, 500 * tries));
  }
}

let wanted = null;                         // the pack on screen: only its download is shown
function loadPack(pack) {
  wanted = pack;
  const old = packs[pack];
  if (old) { delete packs[pack]; return packs[pack] = old; }   // now the most recent
  return packs[pack] = (async () => {
    const buf = await download(pack + ".tzf", (loaded, total) => pack === wanted && post("download", { pack, loaded, total }));
    if (pack === wanted) post("downloaded", { pack });
    const a = put(buf), v = put(vad);
    try {
      const m = checked((e, n) => x.tinyasr_load(a[0], a[1], v[0], v[1], e, n), "Could not load " + pack);
      const p = put(para);
      try { checked((e, n) => x.tinyasr_set_para(m, p[0], p[1], e, n), "Could not load the paragraph model"); } finally { free(p); }
      if (H) x.tinyasr_set_parallel_for(m, x.tinyasr_web_parallel_for(), 0, H + 1);
      return m;
    } finally { free(a); free(v); }
  })().catch((err) => { delete packs[pack]; throw err; });
}

const hold = (m) => { using.set(m, (using.get(m) || 0) + 1); return m; };
const release = (m) => { const n = using.get(m) - 1; if (n) using.set(m, n); else using.delete(m); };
async function trim() {
  for (const k of Object.keys(packs).slice(0, -KEEP)) {
    const p = packs[k], m = await p.catch(() => 0);
    if (m && packs[k] === p && !using.has(m)) { delete packs[k]; x.tinyasr_free(m); }
  }
}

// ------------------------------------------------------------------ engine
function parallel_for(n, task, ctx) {
  ctl[1] = n; ctl[4] = task; ctl[5] = ctx; Atomics.store(ctl, 2, 0); Atomics.store(ctl, 3, 0);
  Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0);
  for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
  for (let k = 0, done; (done = Atomics.load(ctl, 3)) < H; k++) if (k > 2000) Atomics.wait(ctl, 3, done, 1);
}
async function wasm(name) {   // the relaxed SIMD build where the browser has it: same results, faster
  for (const f of [name + "-relaxed.wasm", name + ".wasm"]) {
    const r = await fetch("wasm/" + f).catch(() => null);
    const b = r?.ok ? await r.arrayBuffer() : null;
    if (b && WebAssembly.validate(b)) return b;
  }
  throw new Error("This browser can't run the model (it needs WebAssembly SIMD).");
}
async function startEngine(threads) {
  const now = () => performance.now() / 1000;
  if (threads > 1 && self.crossOriginIsolated && typeof SharedArrayBuffer === "function") {
    const helpers = []; let timer;
    try {
      const mod = new WebAssembly.Module(await wasm("tinyasr-mt"));
      MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
      ctl = new Int32Array(new SharedArrayBuffer(64));   // step, n, next task, helpers done, task, ctx
      x = new WebAssembly.Instance(mod, { env: { memory: MEM, now, parallel_for } }).exports;
      runTask = x.tinyasr_web_task;
      const STACK = 1 << 20;
      await new Promise((resolve, reject) => {
        let up = 0;
        timer = setTimeout(() => reject(new Error("threads did not start")), 10000);
        for (let k = 1; k < threads; k++) {
          const w = new Worker("helper.js"); helpers.push(w);
          w.onerror = w.onmessageerror = (e) => { e.preventDefault?.(); reject(new Error("threads did not start")); };
          w.onmessage = () => { if (++up === threads - 1) resolve(); };
          w.postMessage({ mod, memory: MEM, ctl, top: x.tinyasr_alloc(STACK) + STACK, tls: x.tinyasr_alloc(x.__tls_size.value), spin: 2000 });
        }
      });
      H = helpers.length;
      return;
    } catch (err) {
      helpers.forEach((w) => w.terminate());
      H = 0; runTask = null;
    } finally { clearTimeout(timer); }
  }
  x = new WebAssembly.Instance(new WebAssembly.Module(await wasm("tinyasr")), { env: { now } }).exports;
  MEM = x.memory;
}
async function init(threads) {
  const got = [0, 0, 0], part = (i) => (n) => { got[i] = n; post("starting", { loaded: got[0] + got[1] + got[2] }); };
  const [, v, p, l] = await Promise.all([startEngine(threads), download("silero_vad.onnx", part(0)), download("tinypar.tpar", part(1)), download("tinylid.bin", part(2))]);
  vad = v; para = p;
  const b = put(l), vb = put(vad);
  lid = x.tinylid_load(b[0], b[1]);
  if (!lid) throw new Error("Could not load the language detector");
  if (x.tinylid_set_vad(lid, vb[0], vb[1]) !== 0) throw new Error("Could not load the speech detector");
  free(b); free(vb);
  if (H) x.tinylid_set_parallel_for(lid, x.tinyasr_web_parallel_for(), 0, H + 1);
}

// ------------------------------------------------------ language detection
const speechSeconds = (a) => withPcm(a, (p) => {
  const o = x.tinyasr_alloc(a.length * 4);
  try { return Number(x.tinylid_speech(lid, p, a.length, o)) / SR; } finally { x.tinyasr_dealloc(o, a.length * 4); }
});
function detect(a) {   // { lang, p }, or null when there is no speech
  const c = cstr(DETECTABLE.join(",")), out = x.tinyasr_alloc(48);
  try {
    const rc = withPcm(a, (p) => x.tinylid_detect(lid, p, a.length, c[0], out, 32, out + 32));
    return rc === 1 ? { lang: str(out), p: new Float32Array(MEM.buffer, out + 32, 1)[0] } : null;
  } finally { free(c); x.tinyasr_dealloc(out, 48); }
}

// -------------------------------------------------------------- recordings
const tick = () => new Promise((r) => setTimeout(r, 0));
async function transcribe(id, pcm, lang) {
  let found = null;
  if (lang === "auto") {
    post("stage", { stage: "detect" });
    await tick();
    found = detect(pcm.subarray(0, 60 * SR));
    for (let off = 60 * SR; !found && off < pcm.length; off += 60 * SR) {   // a long silent start
      await tick(); if (id !== job) return;
      found = detect(pcm.subarray(off, off + 60 * SR));
    }
    if (!found) { post("done", { lang: null, ms: 0 }); return; }
    lang = found.lang;
  }
  post("language", { lang, p: found?.p });
  const m = await loadPack(LANGS[lang].pack);
  if (id !== job) return;
  hold(m);
  post("stage", { stage: "transcribe" });
  const l = cstr(lang);
  let f;
  let ms = 0;
  try {
    try { f = checked((e, n) => x.tinyasr_file_new(m, l[0], FILE_BEAM, e, n), "Could not start"); } finally { free(l); }
    const drain = () => {
      const words = [];
      for (let r; (r = x.tinyasr_file_next(f));) words.push(...JSON.parse(str(r)));
      if (words.length) post("words", { words });
    };
    const STEP = 5 * SR;
    for (let off = 0; off < pcm.length; off += STEP) {
      const t = performance.now(), c = pcm.subarray(off, off + STEP);
      withPcm(c, (p) => x.tinyasr_file_push(f, p, c.length));
      drain();
      ms += performance.now() - t;
      post("progress", { done: Math.min(1, (off + STEP) / pcm.length) });
      await tick(); if (id !== job) return;
    }
    const t = performance.now();
    x.tinyasr_file_finish(f); drain();
    ms += performance.now() - t;
    post("done", { lang, ms, seconds: pcm.length / SR });
  } finally { if (f) x.tinyasr_file_free(f); release(m); await trim(); }
}

// -------------------------------------------------------------------- live
// Audio is kept from the start, so a session that opens late (the language was still unknown, or its pack was
// downloading) or in another language hears everything.
const CHECKS = [[1.5, 0.7], [3, 0.5], [6, 0]];         // seconds of speech, how sure to be to start with it
const RECHECKS = [[5, 0.5], [12, 0.5]];                // later looks may still correct it
const FIRM = 0.8;                                      // a language this sure only yields to one at least as sure
let live = null;
function join(chunks) {
  const a = new Float32Array(chunks.reduce((s, c) => s + c.length, 0));
  let k = 0; for (const c of chunks) { a.set(c, k); k += c.length; }
  return a;
}
function closeSession(s) { if (s.ptr) { x.tinyasr_session_free(s.ptr); s.ptr = 0; release(s.pack); } }
async function openSession(s, lang, p) {
  post("language", { lang, p });
  const m = await loadPack(LANGS[lang].pack);
  if (live !== s) return;
  closeSession(s);
  const l = cstr(lang);
  try { s.ptr = checked((e, n) => x.tinyasr_session_new(m, l[0], x.tinyasr_clock(), LIVE_BEAM, 0, e, n), "Could not start"); } finally { free(l); }
  s.pack = hold(m); await trim();
  if (live !== s) return closeSession(s);
  s.lang = lang; s.fed = 0;
  post("reset");
}
function look(s) {   // which language, given what was said so far
  const list = s.ptr ? RECHECKS : CHECKS;
  if (s.auto !== true || s.looks >= list.length) return null;
  const n = s.chunks.reduce((t, c) => t + c.length, 0) / SR, [need, sure] = list[s.looks];
  if (n < need || n < s.nextLook) return null;
  const a = join(s.chunks).subarray(0, 60 * SR), sp = speechSeconds(a);
  if (sp < need) { s.nextLook = n + Math.max(0.3, need - sp); return null; }
  s.looks++;
  const r = detect(a);
  return better(s, r, sure);
}
function better(s, r, sure) {
  if (!r) return null;
  if (r.lang === s.lang) { s.sure = Math.max(s.sure, r.p); return null; }
  return r.p >= (s.sure >= FIRM ? FIRM : sure) ? r : null;
}
// At the end everything was heard: open with the likeliest language, or correct one that was never certain.
function lastLook(s) {
  if (!s.auto || !s.chunks.length || s.looked || (s.ptr && s.sure >= FIRM)) return null;
  s.looked = true;
  return better(s, detect(join(s.chunks).subarray(0, 60 * SR)), s.ptr ? 0.4 : 0);
}
async function pump(s) {
  if (s.busy) return;
  s.busy = true;
  try {
    while (live === s) {
      const had = s.ptr !== 0;
      let r = look(s);
      if (!r && s.stopping) r = lastLook(s);
      if (r) { s.sure = r.p; await openSession(s, r.lang, r.p); if (!had) s.looks = 0; if (live !== s) return; }
      if (s.ptr && s.fed < s.chunks.length) {
        // catch up in half-second pieces, otherwise as it comes
        const part = join(s.chunks.slice(s.fed, s.fed + 12)); s.fed = Math.min(s.chunks.length, s.fed + 12);
        post("events", { events: JSON.parse(str(withPcm(part, (p) => x.tinyasr_session_push(s.ptr, p, part.length)))) });
        await tick();
        continue;
      }
      if (s.stopping) break;
      return;
    }
    if (live !== s) return;
    if (s.ptr) post("events", { events: JSON.parse(str(x.tinyasr_session_finish(s.ptr))) });
    closeSession(s); live = null;
    post("done", { lang: s.lang, live: true });
  } finally { s.busy = false; }
}

// ---------------------------------------------------------------- messages
function cancel() { if (live) { closeSession(live); live = null; } }
onmessage = async ({ data: m }) => {
  try {
    if (m.type === "init") {
      await init(m.threads);
      post("ready", { threads: H + 1 });
    } else if (m.type === "preload") {   // added for the phone app: fetch a language before it is needed
      await loadPack(LANGS[m.lang].pack);
      post("preloaded", { lang: m.lang });
    } else if (m.type === "transcribe") {
      cancel(); job = m.job;
      await transcribe(m.job, m.pcm, m.lang);
    } else if (m.type === "start") {
      cancel(); job = m.job;
      const s = live = { chunks: [], fed: 0, ptr: 0, looks: 0, nextLook: 0, auto: m.lang === "auto", lang: null, sure: 0, looked: false, busy: false, stopping: false };
      if (!s.auto) { s.busy = true; try { await openSession(s, m.lang); } finally { s.busy = false; } await pump(s); }
    } else if (m.type === "audio") {
      if (live && m.job === job) { live.chunks.push(m.pcm); await pump(live); }
    } else if (m.type === "stop") {
      if (live && m.job === job) { live.stopping = true; await pump(live); }
    } else if (m.type === "cancel") {
      cancel(); job = m.job;
    }
  } catch (err) {
    if (m.job !== undefined && m.job !== job) return;
    cancel();
    post("error", { message: String(err?.message || err), fatal: m.type === "init" });
  }
};
