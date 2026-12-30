import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { layerStaticTokens } from '@notrecode/transport'
import { Effect, type Schema } from 'effect'
import { HttpServerRequest, HttpServerResponse } from 'effect/http'
import { BrowserRefused, browserDevToolsFile } from '../src/contracts.ts'
import { makeDevToolsBridge, refusedCommand } from '../src/devtools-bridge.ts'
import { topLevelAwaits, withoutTopLevelAwait } from '../src/devtools-files.ts'
import { httpMount } from '../src/http-mount.ts'
import { browserGroups } from '../src/profiles.ts'

/** What stands between Chrome's DevTools and the page it inspects, and the route its files come from. `devtools.system.test.ts` runs both for real. */

describe('what DevTools may ask of the browser', () => {
  it('passes on what is about the page, and nothing that reaches another tab, the browser or a file', () => {
    for (const method of ['Runtime.evaluate', 'DOM.getDocument', 'Network.enable', 'Target.setAutoAttach', 'Overlay.highlightNode'])
      assert.isUndefined(refusedCommand(method), method)
    for (const method of ['Browser.close', 'Target.createTarget', 'Target.attachToTarget', 'Target.exposeDevToolsProtocol', 'SystemInfo.getInfo'])
      assert.isDefined(refusedCommand(method), method)
    for (const method of ['DOM.setFileInputFiles', 'Page.setDownloadBehavior', 'Extensions.loadUnpacked']) assert.isDefined(refusedCommand(method), method)
    assert.isUndefined(refusedCommand('Page.navigate', { url: 'http://localhost:5173/' }))
    for (const url of ['file:///etc/passwd', 'chrome://settings', undefined]) assert.isDefined(refusedCommand('Page.navigate', { url }), String(url))
  })

  it('reaches a worker inside a frame through both, and gives its answer back under its own session', async () => {
    const sent: Array<string> = []
    const said: Array<unknown> = []
    let acts = 0
    const bridge = makeDevToolsBridge({
      session: {
        send: async (method, params) => {
          sent.push(JSON.stringify({ method, params }))
          return {}
        },
      },
      say: text => said.push(JSON.parse(text)),
      onPersonActs: () => (acts += 1),
    })
    const attached = (sessionId: string) => ({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: {} } })
    const from = (sessionId: string, message: Schema.Json) => ({
      method: 'Target.receivedMessageFromTarget',
      params: { sessionId, message: JSON.stringify(message) },
    })
    bridge.fromPage(attached('frame'))
    bridge.fromPage(from('frame', attached('worker')))
    assert.deepInclude(said[1], { sessionId: 'frame' })

    bridge.fromWindow(JSON.stringify({ id: 7, method: 'Runtime.enable', sessionId: 'worker' }))
    const outer = JSON.parse(sent[0] ?? '{}')
    assert.strictEqual(outer.method, 'Target.sendMessageToTarget')
    assert.strictEqual(outer.params.sessionId, 'frame')
    const middle = JSON.parse(outer.params.message)
    assert.strictEqual(middle.method, 'Target.sendMessageToTarget')
    assert.strictEqual(middle.params.sessionId, 'worker')
    assert.deepStrictEqual(JSON.parse(middle.params.message), { id: 7, method: 'Runtime.enable', params: {} })

    said.length = 0
    // The envelope's own answer is nobody's question; the worker's is.
    bridge.fromPage(from('frame', { id: middle.id, result: {} }))
    bridge.fromPage(from('frame', from('worker', { id: 7, result: { ok: true } })))
    assert.deepStrictEqual(said, [{ id: 7, result: { ok: true }, sessionId: 'worker' }])

    said.length = 0
    bridge.fromWindow(JSON.stringify({ id: 8, method: 'Browser.close', sessionId: 'worker' }))
    assert.deepInclude(said[0], { id: 8, sessionId: 'worker' })
    assert.lengthOf(sent, 1, 'a refused command goes nowhere')
    assert.strictEqual(acts, 0)
    bridge.fromWindow(JSON.stringify({ id: 9, method: 'Runtime.evaluate', params: { expression: 'go()', userGesture: true } }))
    assert.strictEqual(acts, 1)
  })

  it('finds the Chromium that hands out DevTools by its folder in the profile', () => {
    const rows = [' 10 10 node sidecar', ' 20 20 chrome --user-data-dir=/p/one/devtools --x', ' 30 30 chrome --user-data-dir=/p/one-more'].join('\n')
    assert.deepStrictEqual(browserGroups(rows, '/p/one', 10), [20])
  })
})

describe('the files of DevTools as they are kept', () => {
  it('waits for nothing at the top of a module, which an older Safari answers before it ran', () => {
    // As Chromium 1.65.2 of Playwright wrote them, cut to the part that matters.
    const platform =
      'var P={};var D=typeof window<"u",_=!1,Pe=await(async()=>{if(D)return(await import("./browser/browser.js")).HostRuntime.HOST_RUNTIME;if(_)return(await import("./node/node.js")).HostRuntime.HOST_RUNTIME;throw new Error("Unknown runtime!")})();var z={};'
    assert.strictEqual(
      withoutTopLevelAwait('core/platform/platform.js', platform),
      'import*as notrecodeHost from"./browser/browser.js";var P={};var D=typeof window<"u",_=!1,Pe=notrecodeHost.HostRuntime.HOST_RUNTIME;var z={};',
    )
    assert.strictEqual(
      withoutTopLevelAwait(
        'panels/application/preloading/components/components.js',
        'var a=1,Ln=await Ot.CodeHighlighter.languageFromMIME("application/json"),hr=2;',
      ),
      'var a=1,Ln=(Ot.CodeHighlighter.languageFromMIME("application/json").then(language=>{Ln=language}),[]),hr=2;',
    )
    assert.strictEqual(withoutTopLevelAwait('core/sdk/sdk.js', platform), platform)
    assert.lengthOf(topLevelAwaits, 2)
  })
})

describe('the route of DevTools’ files', () => {
  it.live('serves the page with the panel’s script first, in an origin of its own, and each file as Chromium wrote it', () =>
    Effect.gen(function* () {
      const files = new Map([
        [
          '1.2.3/devtools_app.html',
          '<!doctype html>\n<meta charset="utf-8">\n<meta\n http-equiv="Content-Security-Policy" content="x">\n<script src="./a.js"></script>',
        ],
        ['1.2.3/a.js', 'run()'],
      ])
      const kernel = yield* makeKernel([
        definePlugin({
          id: 'files',
          version: '0.0.0',
          operations: [browserDevToolsFile],
          setup: Effect.succeed([
            contribute(browserDevToolsFile).impl({
              name: 'files',
              run: ({ path }) => {
                const text = files.get(path)
                return text === undefined
                  ? Effect.fail(new BrowserRefused({ message: 'no such file', hint: 'Open DevTools again.' }))
                  : Effect.succeed({ bytes: new TextEncoder().encode(text) })
              },
            }),
          ]),
        }),
      ])
      const route = yield* httpMount({
        kernel,
        prefix: '/browser-devtools/',
        entry: undefined,
        participant: { id: 'ada', kind: 'human' },
        authenticate: layerStaticTokens(new Map()),
        resolveSecret: () => Effect.succeed(undefined),
      })
      if (route === undefined) return assert.fail('the route was not mounted')
      const ask = (path: string, headers: Record<string, string> = {}) =>
        route.app.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(new Request(`http://localhost/browser-devtools/${path}`, { headers })),
          ),
          Effect.map(response => HttpServerResponse.toWeb(response)),
        )

      const page = yield* ask('1.2.3/devtools_app.html?panel=console')
      const html = yield* Effect.promise(() => page.text())
      assert.notInclude(html, 'Content-Security-Policy')
      assert.isBelow(html.indexOf('notrecode-bridge.js'), html.indexOf('a.js'))
      assert.match(page.headers.get('content-security-policy') ?? '', /^sandbox allow-scripts;/u)
      assert.strictEqual(page.headers.get('cache-control'), 'no-cache')

      // WebKit does not take `'self'` for the server in a frame with an origin of its own: the policy names it.
      const connect = (headers: Record<string, string>) =>
        ask('1.2.3/devtools_app.html', headers).pipe(
          Effect.map(({ headers: sent }) => /connect-src ([^;]*);/u.exec(sent.get('content-security-policy') ?? '')?.[1]),
        )
      assert.strictEqual(yield* connect({ host: 'box.example.ts.net:7340' }), "'self' http://box.example.ts.net:7340 https://box.example.ts.net:7340")
      assert.strictEqual(yield* connect({ host: '[::1]:7340' }), "'self' http://[::1]:7340 https://[::1]:7340")
      assert.strictEqual(yield* connect({ host: 'a.test; script-src *' }), "'self'")
      assert.strictEqual(yield* connect({ host: '*' }), "'self'")

      const script = yield* ask('1.2.3/a.js')
      assert.strictEqual(yield* Effect.promise(() => script.text()), 'run()')
      assert.match(script.headers.get('content-type') ?? '', /^text\/javascript/u)
      assert.strictEqual(script.headers.get('access-control-allow-origin'), '*')
      assert.strictEqual((yield* ask('1.2.3/gone.js')).status, 404)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
