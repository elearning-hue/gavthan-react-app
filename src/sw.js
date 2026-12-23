// ============================================================================
// sw.js — lets the app open with no connection. Built by vite.config.js, which fills in
// the file list. Only this site's own files are kept: orders and bills never pass through
// here (they go to the database, and store.js keeps unsent ones).
//
//   The page itself   from the network when it answers in 3 s, so a new release shows at
//                     once; otherwise the copy kept here.
//   assets/…          from the copy. Their names change with their content.
// ============================================================================
const FILES = __FILES__;
const CACHE = 'gavthan-__VERSION__';
const HOME = new URL('./', self.location).href;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([HOME, ...FILES.map((f) => new URL(f, HOME).href)])).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  // The release before this one stays: a tab opened earlier may still ask for its files.
  e.waitUntil(caches.keys().then((ks) => Promise.all(
    ks.filter((k) => k.startsWith('gavthan-') && k !== CACHE).slice(0, -1).map((k) => caches.delete(k)),
  )).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !url.href.startsWith(HOME)) return;
  if (e.request.mode === 'navigate') { e.respondWith(page(e.request)); return; }
  if (!url.pathname.includes('/assets/') && !FILES.some((f) => url.href === new URL(f, HOME).href)) return;
  e.respondWith(caches.match(e.request, { ignoreSearch: true }).then((hit) => hit || fetch(e.request)));
});
async function page(req) {
  const kept = () => caches.open(CACHE).then((c) => c.match(HOME));
  try {
    return await Promise.race([fetch(req), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 3000))]);
  } catch {
    return (await kept()) || fetch(req);
  }
}
