// notrecode's service worker: the app shell starts offline; nothing secret is ever cached.
//
// 1. Navigations are network-first. The copy kept for offline start has the `notrecode-token` meta tag removed (the dev
//    server injects the transport token into the page) and an offline notice inside #app, which the app replaces as
//    soon as it boots.
// 2. The manifest, the icons the page declares and build assets named by their content hash (`/assets/index-3f2a9c1b.js`)
//    are cache-first: they never change in place.
// 3. A response is stored only when it is not a page. The server answers an unknown path with its single-page fallback,
//    the page itself, token meta tag included: caching by path alone keeps a page's secret.
// 4. Everything else (the kernel's WebSocket, Vite's dev modules, any request with credentials, every operation) goes
//    straight to the network and is never stored.
// 5. One cache per build: the page registers `/sw.js?build=<id>` (its `notrecode-build` meta tag), so a new build is a
//    new worker with its own cache. Activating it carries the offline shell and the chunks it names over and drops every
//    other build's cache, so the cache holds one build's chunks, never every build `notre serve --hot` ever wrote. A page with no build (a dev server) registers plain `/sw.js`.
//    Only `notrecode-shell*` caches are ours to drop: another thing served from the same origin owns its own.
const shellPrefix = 'notrecode-shell'
const build = new URL(self.location.href).searchParams.get('build')
const version = build === null ? shellPrefix : `${shellPrefix}-${build}`
const shellUrl = '/'
const icons = [
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/icon.svg',
  // The page's `apple-touch-icon`: on a phone this is the only notrecode the home screen draws.
  '/icons/apple-touch-icon.png',
]
const staticAssets = ['/manifest.webmanifest', ...icons]
/** A built asset named by its content hash: `/assets/index-3f2a9c1b.js`, `/assets/base-9f8e7d6c.css`. */
const hashedAsset = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/

/** A copy the cache may hold: whole, answered, and not a page. */
const storable = response => response.ok && !(response.headers.get('content-type') ?? '').includes('text/html')

const offlineNotice =
  // The page carries `<meta name="color-scheme" content="light dark">`, so the canvas already follows the system; the
  // text follows it too, `light-dark()` keeping one declaration readable on both.
  '<div data-offline-shell role="status" style="font:15px/1.6 system-ui,sans-serif;max-width:28rem;margin:20vh auto;padding:0 24px;color:light-dark(#646362,#a7a4a1)">' +
  '<p style="margin:0 0 8px;font-weight:600;color:inherit">notrecode is offline</p>' +
  // The one next step: the machine's own notrecode, then a reload. The page comes back by itself once the network does.
  '<p style="margin:0">Your threads are on the machine running notrecode. Start it there with <code>notre serve</code>, then reload this page. It reconnects on its own when the network is back.</p>' +
  '</div>'

/** The page without its secret: the token meta tag goes, the offline notice fills the empty app container. */
const sanitize = html =>
  html.replace(/<meta[^>]*name=["']notrecode-token["'][^>]*>/gi, '').replace(/<div id="app"><\/div>/, `<div id="app">${offlineNotice}</div>`)

const cacheShell = async response => {
  const html = sanitize(await response.clone().text())
  const cache = await caches.open(version)
  await cache.put(shellUrl, new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Notrecode-Shell': 'sanitized' } }))
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches
      .open(version)
      .then(cache => cache.addAll(staticAssets))
      .then(() => self.skipWaiting()),
  )
})

/** The paths a copy may be kept for: the manifest, the icons, a hashed build asset. The shell has its own path. */
const cacheable = url => staticAssets.includes(url.pathname) || hashedAsset.test(url.pathname)

/**
 * Whether a stored copy still follows these rules: an entry that an earlier worker kept by path prefix — the fallback
 * page under an `/assets/` name, say — goes on activate instead of being served offline forever.
 */
const kept = async (request, cache) => {
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return false
  const response = await cache.match(request)
  if (response === undefined) return false
  // The shell is a page by design, and the only one: it says so, in the header `cacheShell` writes it with.
  if (url.pathname === shellUrl) return response.headers.get('X-Notrecode-Shell') === 'sanitized'
  return cacheable(url) && storable(response)
}

/** The hashed chunks a shell page loads: without them a carried shell cannot start offline. */
const namedChunks = html => [...html.matchAll(/["'](\/assets\/[^"']+)["']/g)].map(match => match[1]).filter(path => hashedAsset.test(path))

/**
 * The offline shell an earlier build kept, and the chunks it names, moved into this build's cache before the earlier
 * caches go: the HTTP cache may still hold those chunks, but nothing promises it.
 */
const carryShell = async (keys, cache) => {
  if ((await cache.match(shellUrl)) !== undefined) return
  for (const key of keys) {
    if (key === version) continue
    const older = await caches.open(key)
    const shell = await older.match(shellUrl)
    if (shell === undefined || !(await kept(new Request(shellUrl), older))) continue
    for (const chunk of namedChunks(await shell.clone().text())) {
      const copy = await older.match(chunk)
      if (copy !== undefined && storable(copy)) await cache.put(chunk, copy)
    }
    return cache.put(shellUrl, shell)
  }
}

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      const cache = await caches.open(version)
      await carryShell(keys, cache)
      // Only builds' caches: `notrecode-answers-v1` (the page's conditional reads) outlives a build.
      await Promise.all(keys.filter(key => key !== version && key.startsWith(shellPrefix)).map(key => caches.delete(key)))
      const requests = await cache.keys()
      await Promise.all(requests.map(async request => ((await kept(request, cache)) ? undefined : cache.delete(request))))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || request.headers.has('Authorization')) return
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok && url.pathname === shellUrl) event.waitUntil(cacheShell(response))
          return response
        })
        .catch(() =>
          caches
            .open(version)
            .then(cache => cache.match(shellUrl))
            .then(cached => cached ?? Response.error()),
        ),
    )
    return
  }
  if (!cacheable(url)) return
  event.respondWith(
    caches.open(version).then(cache =>
      cache.match(request).then(
        cached =>
          cached ??
          fetch(request).then(response => {
            if (storable(response)) event.waitUntil(cache.put(request, response.clone()))
            return response
          }),
      ),
    ),
  )
})

// Web Push: the inbox server sends `{ title, label, tag, url, thread, category, silent }` (plugins/inbox/src/web-push).
// Never a body: like the desktop notifier, a push names the title and the subject's label (a match code), and the row
// itself opens on tap. A payload that is not JSON still shows a generic notification, so a push is never silent by
// accident, and its text is never shown because the server never puts a body there.
const pushPayload = event => {
  try {
    return event.data?.json() ?? {}
  } catch {
    return { title: 'notrecode', label: 'A notification arrived.' }
  }
}

self.addEventListener('push', event => {
  const payload = pushPayload(event)
  event.waitUntil(
    self.registration.showNotification(payload.title ?? 'notrecode', {
      body: typeof payload.label === 'string' ? payload.label : '',
      // One inbox row, one notification: a repeat push for the same row replaces it instead of stacking.
      tag: payload.tag,
      silent: payload.silent === true,
      data: { url: payload.url ?? '/' },
    }),
  )
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const url = event.notification.data?.url ?? '/'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clients => {
      // An open notrecode tab is focused and navigated instead of opening a second one.
      const open = clients.find(client => new URL(client.url).origin === self.location.origin)
      if (open === undefined) return self.clients.openWindow(url)
      return open.navigate(url).then(() => open.focus())
    }),
  )
})
