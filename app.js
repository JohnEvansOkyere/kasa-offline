// Phone front end for TinyASR. The engine (worker.js, helper.js, mic.js, models.js) comes from
// https://huggingface.co/spaces/mrfakename/tinyasr (GPL-3.0); this app is under the same licence.
const $ = (id) => document.getElementById(id);
const textEl = $("text"), recBtn = $("rec"), langEl = $("lang"), statusEl = $("status"), bar = $("bar");
const HINT = "Tap the button and speak.";
const CHOICES = ["en", "fr", "es", "pt", "de", "ar", "hi", "zh-Hans"];

let engine = false, ready = false, job = 0, busy = false, rec = null, wake = null;
let words = [], open = [], tail = [];

function status(t, err = false) { statusEl.textContent = t; statusEl.classList.toggle("err", err); }
function progress(p) { bar.hidden = p === null; if (p !== null) bar.firstElementChild.style.width = `${100 * p}%`; }
function net() { const on = navigator.onLine; $("net").textContent = on ? "Online" : "No internet"; $("net").classList.toggle("off", !on); }
function update() {
  recBtn.disabled = !rec && (!ready || busy);
  recBtn.classList.toggle("on", !!rec);
  recBtn.setAttribute("aria-label", rec ? "Stop recording" : "Start recording");
  langEl.disabled = $("file").disabled = !engine || !!rec || busy;
  $("copy").disabled = $("clear").disabled = !words.length || !!rec || busy;
}

// ---------------------------------------------------------------- text
const isBreak = (w) => /^\n+$/.test(w.text);
function plain(ws) {
  let s = "", prev = null;
  for (const w of ws) { s += (!prev || w.join || isBreak(w) || isBreak(prev) ? "" : " ") + w.text; prev = w; }
  return s;
}
function render(hint = HINT) {
  const solid = plain([...words, ...open]), all = plain([...words, ...open, ...tail]);
  textEl.classList.toggle("empty", !all);
  if (!all) { textEl.textContent = hint; return; }
  const t = document.createElement("span");
  t.className = "tail"; t.textContent = all.slice(solid.length);
  textEl.replaceChildren(solid, t);
  textEl.scrollTop = textEl.scrollHeight;
}
function reset() { words = []; open = []; tail = []; }

// -------------------------------------------------------------- engine
const worker = new Worker("worker.js");
worker.onerror = (e) => status("Could not start: " + (e.message || "worker error"), true);
function preload() {
  ready = false; job++; busy = false; update();
  status(`Loading ${LANGS[langEl.value].name}…`);
  worker.postMessage({ type: "cancel", job });
  worker.postMessage({ type: "preload", job, lang: langEl.value });
}
worker.onmessage = ({ data: m }) => {
  if (m.type === "starting") return status(`Getting ready: ${(m.loaded / 1e6).toFixed(1)} of 6.5 MB, first time only`);
  if (m.type === "ready") { engine = true; return preload(); }
  if (m.type === "error" && m.fatal) return status(navigator.onLine ? m.message : "Connect once to download the model, then reopen the app.", true);
  if (m.job !== job) return;
  if (m.type === "download") {
    progress(m.total ? m.loaded / m.total : 0);
    status(`Downloading ${LANGS[langEl.value].name}: ${(m.loaded / 1e6).toFixed(0)} of ${(m.total / 1e6).toFixed(0)} MB, first time only`);
  } else if (m.type === "downloaded") { progress(null); status("Loading…"); }
  else if (m.type === "preloaded") { if (m.lang === langEl.value) { ready = true; progress(null); status("Ready"); update(); } }
  else if (m.type === "progress") progress(m.done);
  else if (m.type === "words") { words.push(...m.words); render(); }
  else if (m.type === "reset") { reset(); render("Listening…"); }
  else if (m.type === "events") {
    for (const e of m.events) {
      if (e.type === "commit") { open = []; tail = []; words.push(...e.words); }
      else if (e.type === "replace") { reset(); words.push(...e.words); }
      else if (e.type === "partial") { open = e.open; tail = e.tail; }
    }
    render("Listening…");
  } else if (m.type === "done") {
    busy = false; open = []; tail = []; progress(null);
    render("No speech heard. Try again.");
    status(m.ms ? `${m.seconds.toFixed(0)} s of audio in ${(m.ms / 1000).toFixed(1)} s` : "Ready"); update();
  } else if (m.type === "error") {
    if (rec) closeRec();
    busy = false; progress(null); status(m.message, true); render(); update();
  }
};

// ---------------------------------------------------------- microphone
// iPhones fetch worklet scripts past the service worker, so by address this fails with no internet.
// The script is read into memory at start-up and handed over from there.
const micCode = fetch("mic.js").then((r) => { if (!r.ok) throw new Error("status " + r.status); return r.text(); });
micCode.catch(() => {});
async function micNode(ctx, onChunk) {
  const code = await micCode;
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  try {
    await ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(ctx, "mic");
    node.port.onmessage = (e) => onChunk(e.data);
    return node;
  } catch {   // the older way to read the microphone, running the same resampler
    let Mic;
    new Function("AudioWorkletProcessor", "registerProcessor", "sampleRate", code)(
      class { constructor() { this.port = { postMessage: onChunk }; } }, (_, c) => { Mic = c; }, ctx.sampleRate);
    const mic = new Mic(), node = ctx.createScriptProcessor(4096, 1, 1);
    node.onaudioprocess = (e) => mic.process([[e.inputBuffer.getChannelData(0)]]);
    return node;
  } finally { URL.revokeObjectURL(url); }
}
async function openMic(onChunk) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
  const ctx = new AudioContext();
  let node;
  try {
    node = await micNode(ctx, onChunk);
    ctx.createMediaStreamSource(stream).connect(node);
    node.connect(ctx.destination);   // silent; keeps the node running
    if (ctx.state === "suspended") await ctx.resume();
  } catch (e) { closeMic({ stream, ctx }); throw e; }
  return { stream, ctx, node };   // node is kept so it is not garbage collected
}
function closeMic(m) { m?.stream.getTracks().forEach((t) => t.stop()); m?.ctx.close(); }
async function start() {
  if (!navigator.mediaDevices?.getUserMedia) return status("The microphone needs a secure (https) page.", true);
  reset(); render("Listening…"); job++;
  const r = rec = { job, mic: null, timer: 0 };
  status("Waiting for the microphone…"); update();
  worker.postMessage({ type: "start", job, lang: langEl.value });
  try {
    const mic = await openMic((pcm) => { if (rec === r) worker.postMessage({ type: "audio", job: r.job, pcm }); });
    if (rec !== r) return closeMic(mic);
    r.mic = mic;
  } catch (e) {
    if (rec !== r) return;
    closeRec(); job++; worker.postMessage({ type: "cancel", job }); render(); update();
    return status(e.name === "NotAllowedError" ? "Allow the microphone in your browser settings, then try again." : "Microphone unavailable: " + e.message, true);
  }
  const t0 = Date.now();
  const show = () => { const s = Math.floor((Date.now() - t0) / 1000); status(`Listening ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`); };
  show(); r.timer = setInterval(show, 500);
  try { const w = await navigator.wakeLock?.request("screen"); if (rec === r) wake = w; else w?.release(); } catch {}
}
function closeRec() { const r = rec; rec = null; clearInterval(r.timer); closeMic(r.mic); wake?.release(); wake = null; return r; }
function stop() { const r = closeRec(); busy = true; status("Finishing…"); update(); worker.postMessage({ type: "stop", job: r.job }); }

// --------------------------------------------------------------- files
async function openFile(f) {
  busy = true; reset(); render("Opening…"); update();
  let pcm;
  try {
    const d = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(await f.arrayBuffer());
    pcm = new Float32Array(d.length);
    for (let c = 0; c < d.numberOfChannels; c++) { const x = d.getChannelData(c); for (let i = 0; i < x.length; i++) pcm[i] += x[i] / d.numberOfChannels; }
  } catch { busy = false; render(); update(); return status("This file could not be opened as audio.", true); }
  job++; status("Transcribing…"); render("Transcribing…");
  worker.postMessage({ type: "transcribe", job, pcm, lang: langEl.value });
}

// ------------------------------------------------------------ controls
langEl.append(...CHOICES.map((c) => new Option(LANGS[c].name, c)));
try { const l = localStorage.getItem("lang"); if (CHOICES.includes(l)) langEl.value = l; } catch {}
langEl.addEventListener("change", () => { try { localStorage.setItem("lang", langEl.value); } catch {} preload(); });
recBtn.addEventListener("click", () => rec ? stop() : start());
$("file").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f && ready) openFile(f); });
$("clear").addEventListener("click", () => { reset(); render(); status("Ready"); update(); });
$("copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText(plain(words)); status("Copied"); } catch { status("Copy failed. Select the text instead.", true); }
});
addEventListener("online", () => { net(); if (engine && !ready) preload(); });
addEventListener("offline", net);
net(); render(); update();
navigator.serviceWorker?.register("sw.js").catch(() => {});
navigator.storage?.persist?.().catch(() => {});
worker.postMessage({ type: "init", threads: Math.min(4, navigator.hardwareConcurrency || 1) });
