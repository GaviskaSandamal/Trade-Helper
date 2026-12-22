const CACHE_NAME = "hl-supertrend-v2-32";
const ASSETS = ["./", "./index.html", "./styles.css", "./manifest.json", "./icon.svg", "./js/app_v2.js", "./js/binance_multi.js", "./js/strategy_v2.js", "./js/alerts.js", "./js/history_loader.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(ASSETS)));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
