// Minimal installable PWA assets served directly from memory by `ws-server.ts` (v0.9.1).
// Zero external URLs or CDN assets; the service worker strictly bypasses `/api/*`,
// `/ws`, and non-GET requests so authenticated data or tokens are never cached.

const APP_MANIFEST = JSON.stringify(
  {
    name: "Herald Workbench",
    short_name: "Herald",
    description: "Local ACP agent orchestrator and Kanban workbench",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#0f1218",
    theme_color: "#0f1218",
    icons: [
      {
        src: "/icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any maskable",
      },
    ],
  },
  null,
  2,
);

const APP_ICON_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 192 192" width="192" height="192">
  <rect width="192" height="192" rx="40" fill="#0f1218"/>
  <rect x="8" y="8" width="176" height="176" rx="34" fill="#161b24" stroke="#2c3441" stroke-width="2"/>
  <path d="M96 34 L150 96 L96 158 L42 96 Z" fill="#4b8bff"/>
  <path d="M96 62 L126 96 L96 130 L66 96 Z" fill="#0f1218"/>
  <circle cx="96" cy="96" r="10" fill="#e8ecf3"/>
</svg>
`;

const SERVICE_WORKER_JS = `/* Herald minimal offline shell service worker (never caches /api/* or /ws). */
self.addEventListener("install", function (event) {
  self.skipWaiting();
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (!req || req.method !== "GET") return;
  try {
    var url = new URL(req.url);
    if (url.pathname.indexOf("/api/") === 0 || url.pathname === "/ws" || url.pathname === "/health") {
      return;
    }
  } catch (_) {
    return;
  }
  event.respondWith(fetch(req));
});
`;

export function renderManifestJson(): string {
  return APP_MANIFEST;
}

export function renderAppIconSvg(): string {
  return APP_ICON_SVG;
}

export function renderServiceWorkerJs(): string {
  return SERVICE_WORKER_JS;
}
