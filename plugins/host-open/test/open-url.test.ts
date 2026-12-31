import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeHostOpenPlugin } from '@notrecode/host-open'
import { CallerGrant, CallerOwner, withInvocation } from '@notrecode/kernel/invocation'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { hostOpenUrl } from '../src/contracts.ts'

/**
 * `machine.openUrl`: a link pressed in the installed app, opened in the machine's default browser. The browser is a stub
 * `BROWSER` names, which records its argv, so no test opens a window.
 */

const scratch = (exit = 0) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-open-url-' })
    const argv = path.join(home, 'argv.txt')
    const browser = path.join(home, 'browser')
    yield* fs.writeFileString(browser, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argv}"\nexit ${exit}\n`)
    yield* fs.chmod(browser, 0o755)

    return { home, browser, opened: fs.readFileString(argv).pipe(Effect.orElseSucceed(() => '')) }
  })

const kernelWith = (options: { readonly home: string; readonly browser: string; readonly linksInDefaultBrowser?: boolean | undefined }) =>
  makeKernel(
    [
      page,
      makeHostOpenPlugin({
        home: options.home,
        applicationsDirs: [],
        ...(options.linksInDefaultBrowser === undefined ? {} : { linksInDefaultBrowser: options.linksInDefaultBrowser }),
      }),
    ],
    {},
  ).pipe(
    Effect.provide(
      Layer.merge(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: '', HOME: options.home, BROWSER: options.browser } }))),
    ),
  )

/** What lists the page's contributions, which the web app defines. */
const page = definePlugin({
  id: 'page-fixture',
  version: '0.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'fixture', run: () => Effect.succeed([]) })]),
})

describe('machine.openUrl', () => {
  it.effect("opens the address as one argument for the owner's own page", () =>
    Effect.gen(function* () {
      const { home, browser, opened } = yield* scratch()
      const kernel = yield* kernelWith({ home, browser })
      const answer = yield* withInvocation({ participant: { id: 'web-dev', kind: 'human' }, scope: {}, correlationId: 'test' })(
        kernel.invoke(hostOpenUrl, { url: 'https://x.dev/a b?c=1&d=$(id)' }),
      ).pipe(Effect.provideService(CallerOwner, true))
      assert.strictEqual(answer.url, 'https://x.dev/a%20b?c=1&d=$(id)')
      assert.strictEqual(yield* opened, `${answer.url}\n`)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses another device, an agent and anything but http(s), before any browser starts', () =>
    Effect.gen(function* () {
      const { home, browser, opened } = yield* scratch()
      const kernel = yield* kernelWith({ home, browser })
      const as = (participant: { readonly id: string; readonly kind: 'human' | 'agent' }) =>
        withInvocation({ participant, scope: {}, correlationId: 'test' })(kernel.invoke(hostOpenUrl, { url: 'https://x.dev/' }))
      const phone = yield* as({ id: 'phone', kind: 'human' }).pipe(Effect.provideService(CallerGrant, new Set(['machine.openUrl'])), Effect.flip)
      assert.deepInclude(phone, { _tag: 'OpenRefused', reason: 'remote-caller' })
      const agent = yield* as({ id: 'default', kind: 'agent' }).pipe(Effect.flip)
      assert.deepInclude(agent, { _tag: 'OpenRefused', reason: 'not-a-person' })
      const relayed = yield* kernel
        .invoke(hostOpenUrl, { url: 'https://x.dev/' })
        .pipe(
          withInvocation({ participant: { id: 'bob', kind: 'human', onBehalfOf: { id: 'alice', kind: 'human' } }, scope: {}, correlationId: 'relayed' }),
          Effect.flip,
        )
      assert.deepInclude(relayed, { _tag: 'OpenRefused', reason: 'not-a-person' })
      for (const url of ['file:///etc/passwd', 'javascript:alert(1)', '--help', 'x.dev']) {
        const refused = yield* kernel.invoke(hostOpenUrl, { url }).pipe(Effect.flip)
        assert.deepInclude(refused, { _tag: 'OpenRefused', reason: 'not-a-web-address' }, url)
      }
      assert.strictEqual(yield* opened, '')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('says a browser that failed, and one BROWSER=none keeps closed', () =>
    Effect.gen(function* () {
      const { home, browser } = yield* scratch(3)
      const url = 'https://x.dev/'
      const failed = yield* (yield* kernelWith({ home, browser })).invoke(hostOpenUrl, { url }).pipe(Effect.flip)
      assert.deepInclude(failed, { _tag: 'OpenRefused', reason: 'launch-failed' })
      const none = yield* (yield* kernelWith({ home, browser: 'none' })).invoke(hostOpenUrl, { url }).pipe(Effect.flip)
      assert.deepInclude(none, { _tag: 'OpenRefused', reason: 'launch-failed' })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('adds its page listener unless linksInDefaultBrowser is off', () =>
    Effect.gen(function* () {
      const { home, browser } = yield* scratch()
      const listed = (linksInDefaultBrowser?: boolean) =>
        Effect.gen(function* () {
          const kernel = yield* kernelWith({ home, browser, linksInDefaultBrowser })
          const entries = yield* kernel.invoke(uiContributions, {})

          return entries.some(entry => entry._tag === 'SlotItem' && entry.id === 'host-open.links')
        })
      assert.isTrue(yield* listed())
      assert.isFalse(yield* listed(false))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
