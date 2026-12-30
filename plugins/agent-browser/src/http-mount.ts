import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { HttpMount, MountedRoute } from '@notrecode/transport/http-mount'
import { Effect } from 'effect'
import { type Headers, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { browserDevToolsFile } from './contracts.ts'
import { devToolsBridgeFile, devToolsBridgeScript, devToolsPage, devToolsPageWithBridge } from './devtools-window.ts'

/** These files are the same for everyone and say nothing of any thread, so reading one needs no sign-in. */
const devToolsInvocation = { participant: { id: 'browser-devtools', kind: 'service' as const }, scope: {}, correlationId: 'browser-devtools' }

const types = new Map([
  ['html', 'text/html; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['json', 'application/json'],
  ['svg', 'image/svg+xml'],
  ['avif', 'image/avif'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['wasm', 'application/wasm'],
  ['woff2', 'font/woff2'],
])

/** A host as a browser sends it, and nothing a policy could read as more than one. */
const hostName = /^(?:[a-z\d._-]+|\[[\da-f:.]+\])(?::\d{1,5})?$/iu

/**
 * The server's own addresses, as this request names them. `'self'` alone is not enough: the frame DevTools runs in has an
 * origin of its own, and WebKit (Safari, the macOS app) then takes `'self'` for that one and refuses DevTools its texts.
 */
const own = (headers: Headers.Headers) => {
  const hosts = new Set([headers['host'], headers['x-forwarded-host']].filter(host => host !== undefined && hostName.test(host)))
  return ["'self'", ...[...hosts].flatMap(host => [`http://${host}`, `https://${host}`])].join(' ')
}

const always = {
  'x-content-type-options': 'nosniff',
  // The frame DevTools runs in has an origin of its own, for which every file here is another site's.
  'access-control-allow-origin': '*',
}
/** `sandbox`: opened as a page of its own it gets that same origin, so DevTools never runs as part of NOTREcode. */
const policy = (self: string) =>
  `sandbox allow-scripts; default-src 'none'; script-src ${self} blob:; worker-src blob:; style-src ${self} 'unsafe-inline'; img-src ${self} data: blob:; font-src ${self}; connect-src ${self}; base-uri 'none'; form-action 'none'`

/** `GET /browser-devtools/<version>/<file>`: Chrome's DevTools, as the installed Chromium brought them, for the frame of the Browser panel. */
const devToolsRoute = ({ kernel, prefix }: { readonly kernel: KernelShape; readonly prefix: string }): MountedRoute => ({
  prefix,
  app: Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    if (request.method !== 'GET') return HttpServerResponse.jsonUnsafe({ error: 'GET only' }, { status: 405 })
    const path = (request.url.split('?')[0] ?? '').slice(prefix.length)
    const guarded = { ...always, 'content-security-policy': policy(own(request.headers)) }
    const changing = { ...guarded, 'cache-control': 'no-cache' }
    // The version is in the address.
    const lasting = { ...guarded, 'cache-control': 'public, max-age=31536000, immutable' }
    const contentType = types.get(path.split('.').at(-1) ?? '') ?? 'application/octet-stream'
    if (path.endsWith(`/${devToolsBridgeFile}`)) return HttpServerResponse.text(devToolsBridgeScript, { contentType, headers: changing })

    return yield* kernel.invoke(browserDevToolsFile, { path }).pipe(
      Effect.map(({ bytes }) =>
        path.endsWith(`/${devToolsPage}`)
          ? HttpServerResponse.text(devToolsPageWithBridge(new TextDecoder().decode(bytes)), { contentType, headers: changing })
          : HttpServerResponse.uint8Array(bytes, { contentType, headers: lasting }),
      ),
      Effect.catch(error =>
        Effect.succeed(
          error._tag === 'BrowserRefused'
            ? HttpServerResponse.jsonUnsafe({ error: `${error.message}. ${error.hint}` }, { status: 404 })
            : HttpServerResponse.jsonUnsafe({ error: 'The browser is off; turn it on with `notre plugins enable agent-browser`.' }, { status: 404 }),
        ),
      ),
      Effect.provideService(CurrentInvocation, devToolsInvocation),
    )
  }),
})

export const httpMount: HttpMount = ({ kernel, prefix }) => Effect.succeed(devToolsRoute({ kernel, prefix }))
