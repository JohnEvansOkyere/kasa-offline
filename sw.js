// Keeps the app itself on the phone. The speech models are cached separately by worker.js.
const SHELL = "shell-v2";
const FILES = ["./", "style.css", "app.js", "models.js", "worker.js", "helper.js", "mic.js", "manifest.webmanifest", "icon-192.png", "icon-512.png",
  "wasm/tinyasr.wasm", "wasm/tinyasr-relaxed.wasm", "wasm/tinyasr-mt.wasm", "wasm/tinyasr-mt-relaxed.wasm"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys()
  .then((ks) => Promise.all(ks.filter((k) => k.startsWith("shell-") && k !== SHELL).map((k) => caches.delete(k))))
  .then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(SHELL).then(async (c) =>
    (await c.match(e.request.mode === "navigate" ? "./" : e.request, { ignoreSearch: true })) || fetch(e.request)));
});
