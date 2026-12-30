import { BrowserRefused } from '@notrecode/agent-browser/contracts'
import { engineNotReady, registerEngine } from '@notrecode/agent-browser/engine'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Effect, Redacted } from 'effect'
import type { BrowserCdpSettings } from './settings.ts'

const engine = 'cdp'

/**
 * A browser that already runs, as one more engine of the Browser plugin: this plugin only says where it is. The sidecar
 * of the thread attaches to it over the Chrome DevTools Protocol and does everything else as it does with its own
 * Chromium: the live view, the hand-off, and the question before a page leaves this machine.
 *
 * The address is read when a thread opens, so a secret that was just set or replaced needs no reload.
 */
export const browserCdpPlugin = ({ endpoint, label = 'Your Chrome (CDP)', profile = 'fresh' }: BrowserCdpSettings) =>
  definePlugin({
    id: 'browser-cdp',
    version: '0.1.0',
    operations: [],
    setup: Effect.gen(function* () {
      const info = {
        engine,
        label,
        description:
          profile === 'own'
            ? 'A Chrome that already runs, in its own profile: pages open signed in as its user.'
            : 'A Chrome that already runs, in a private window without its sign-ins.',
      }
      if (endpoint === undefined)
        return registerEngine(
          engineNotReady({
            ...info,
            ready: false,
            hint: 'Start Chrome with `--remote-debugging-port=9222 --user-data-dir=<a new folder>`, then give its address: `notre plugins configure browser-cdp` (endpoint `http://127.0.0.1:9222`).',
          }),
        )
      const secrets = yield* Secrets
      const address = endpoint.startsWith('secret:')
        ? secrets.resolve(endpoint).pipe(Effect.mapError(({ message, hint }) => new BrowserRefused({ message, hint })))
        : Effect.succeed(Redacted.make(endpoint))

      return registerEngine({
        info: { ...info, ready: true },
        open: Effect.map(address, found => ({ _tag: 'Connect', endpoint: found, fresh: profile === 'fresh' })),
      })
    }),
  })
