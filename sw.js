/**
 * N76 Watchface Studio — Offline-First Service Worker
 *
 * Strategy:
 *  - App shell (HTML, CSS, JS, catalog, icons): precached on install,
 *    network-first when online with instant offline fallback.
 *  - Watchface assets (.bin, .png, .gif under assets/faces/): cache-first
 *    across versioned `n76-studio-assets-*` caches so offline vault downloads
 *    and browsed faces stay available with zero signal.
 */

const SHELL_CACHE = "n76-studio-shell-v8";
const RUNTIME_ASSET_CACHE = "n76-studio-assets-runtime";

const SHELL_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./css/tokens.css",
  "./css/app.css",
  "./js/app.js",
  "./js/ble_client.js",
  "./js/ble_protocol.js",
  "./js/wf_format.js",
  "./js/wf_recolor.js",
  "./data/catalog.json",
  "./data/precache_assets.json",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (k) =>
                k.startsWith("n76-studio-shell-") && k !== SHELL_CACHE,
            )
            .map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Watchface binaries & previews: Cache-first (checks Offline Vault cache first)
  if (url.pathname.includes("/assets/faces/")) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((resp) => {
          if (resp.ok) {
            const copy = resp.clone();
            caches.open(RUNTIME_ASSET_CACHE).then((c) => c.put(req, copy));
          }
          return resp;
        });
      }),
    );
    return;
  }

  // App shell & catalog: Network-first with seamless offline fallback
  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp.ok) {
          const copy = resp.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(req, copy));
        }
        return resp;
      })
      .catch(() => caches.match(req).then((c) => c || caches.match("./index.html"))),
  );
});
