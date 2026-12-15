const CACHE_NAME = "hl-supertrend-v2-3";
const ASSETS = ["./", "./index.html", "./styles.css", "./manifest.json", "./icon.svg", "./js/app_v2.js", "./js/binance_multi.js", "./js/strategy_v2.js", "./js/alerts.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(ASSETS)));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  if (new URL(e.request.url).origin !== self.location.origin) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
