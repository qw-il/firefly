// Firefly's service worker: lets the site be installed as an app, and shows a friendly page when the
// server can't be reached. It handles nothing but full page loads, so playback and seeking are unaffected.
const OFFLINE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Firefly</title><meta name="theme-color" content="#07090d"><style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#07090d;color:#eef1f6;font:16px/1.5 system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box}
h1{font-weight:500;font-size:26px;margin:0 0 8px}p{color:#8f99aa;margin:0 0 20px}
button{font:inherit;padding:10px 20px;border-radius:999px;border:0;background:#ffc94a;color:#1a1405;font-weight:600;cursor:pointer}
</style></head><body><main><h1>Firefly can’t be reached</h1><p>The server PC may be off or asleep, or this device isn’t on the same network.</p>
<button onclick="location.reload()">Try again</button></main></body></html>`;
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(OFFLINE, { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
