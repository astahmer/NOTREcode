import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { pairedTools, platform, seeAttached, type Viewport, webmcpBrowser } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Add a machine… with the tailscale built-in on: the dialog lists the tailnet's computers (web-app's `servers.suggest`,
 * which tailscale wraps) and a pick fills the address and tests it. A fake `tailscale` first on the dev process's PATH
 * answers `status --json` with synthetic peers (`box-b.tail0000.ts.net`), never the owner's tailnet.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const peer = (id: string, name: string, os: string, online: boolean, ip: string) => ({
  ID: id,
  HostName: name,
  DNSName: `${name}.tail0000.ts.net.`,
  OS: os,
  TailscaleIPs: [ip],
  Online: online,
  LastSeen: '2026-12-04T09:30:00Z',
})

const status = JSON.stringify({
  BackendState: 'Running',
  Self: peer('self', 'box-a', 'macOS', true, '100.64.0.1'),
  CurrentTailnet: { Name: 'tail0000.ts.net', MagicDNSSuffix: 'tail0000.ts.net' },
  Peer: {
    linux: peer('linux', 'box-b', 'linux', true, '100.64.0.2'),
    windows: peer('windows', 'studio-pc', 'windows', false, '100.64.0.3'),
    phone: peer('phone', 'phone-a', 'iOS', true, '100.64.0.4'),
  },
})

const fakeTailscaleOnPath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-fake-tailscale-' })
  yield* fs.writeFileString(path.join(bin, 'status.json'), status)
  const program = path.join(bin, 'tailscale')
  yield* fs.writeFileString(program, ['#!/bin/sh', `[ "$*" = 'status --json' ] && exec /bin/cat '${path.join(bin, 'status.json')}'`, 'exit 0', ''].join('\n'))
  yield* fs.chmod(program, 0o755)

  return bin
})

describe('web: Add a machine… suggestions', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'lists the tailnet computers, online first, and a pick fills the address and tests it',
      () =>
        Effect.gen(function* () {
          const bin = yield* fakeTailscaleOnPath
          const { paths, open, pageErrors } = yield* openLiveSession('[]', {
            browserArgs: webmcpBrowser,
            env: { NOTRECODE_WEB_ENABLE: 'tailscale', PATH: `${bin}:${globalThis.process?.env.PATH ?? ''}` },
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const { call } = yield* pairedTools(page, viewport)
            const opened = yield* call('page.composer.machine.add')
            assert.isFalse(opened.isError, opened.content[0]?.text ?? '')
            yield* seeAttached(page, '[data-machine-suggestion="http://box-b.tail0000.ts.net:7340"][data-online="true"]')
            yield* seeAttached(page, '[data-machine-suggestion="http://studio-pc.tail0000.ts.net:7340"][data-online="false"]')
            const rows = yield* Effect.promise(() =>
              page.locator('[data-machine-suggestion]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-machine-suggestion'))),
            )
            assert.deepStrictEqual(rows, ['http://box-b.tail0000.ts.net:7340', 'http://studio-pc.tail0000.ts.net:7340'], 'phones are not offered')
            yield* paths.shoot(page, `add-machine-suggestions-${viewport.name}.png`)
            yield* Effect.promise(() => page.locator('[data-machine-suggestion="http://box-b.tail0000.ts.net:7340"]').click())
            // Nothing serves box-b in this run: the pick ran Test connection, which is either still trying or has said so.
            yield* seeAttached(page, '[data-machine-error], [data-machine-test][disabled]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-machine-address]').inputValue()), 'http://box-b.tail0000.ts.net:7340')
            // Owner round 35 #1: the test's checks, one per line. This run's own kernel is a `notre serve` that answers.
            const kernel = yield* Effect.promise(() =>
              page.evaluate(() => `http://${new URL(document.querySelector('meta[name="notrecode-ws"]')?.getAttribute('content') ?? '').host}`),
            )
            yield* Effect.promise(() => page.locator('[data-machine-address]').fill(kernel))
            // Enter tests the address typed now, replacing the box-b test still trying.
            yield* Effect.promise(() => page.locator('[data-machine-address]').press('Enter'))
            yield* seeAttached(page, '[data-machine-code-check="needed"], [data-machine-error]')
            const failed = yield* Effect.promise(() => page.locator('[data-machine-error]').allTextContents())
            assert.deepStrictEqual(failed, [], kernel)
            yield* paths.shoot(page, `add-machine-checks-${viewport.name}.png`)
            // Closing it keeps what was typed: the next open restores the address. Where it sits, and a press outside it, are
            // in card-boxes.system.test.ts.
            yield* Effect.promise(() => page.locator('[data-machine-address]').press('Escape'))
            yield* Effect.promise(() => page.locator('[data-add-machine-dialog]').waitFor({ state: 'detached', timeout: 10_000 }))
            assert.isFalse((yield* call('page.composer.machine.add')).isError)
            yield* seeAttached(page, '[data-machine-address]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-machine-address]').inputValue()), kernel)
            // The add-flow council: Back returns to Runs on, and its Add a machine… row comes back to the same draft.
            yield* Effect.promise(() => page.locator('[data-machine-back]').click())
            yield* seeAttached(page, '[data-host-option="add-machine"]')
            yield* Effect.promise(() => page.locator('[data-host-option="add-machine"]').click())
            yield* seeAttached(page, '[data-machine-address]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-machine-address]').inputValue()), kernel)
            // Connect runs in the background: the form closes, and this kernel's refusal of a made-up code waits on the chip.
            yield* Effect.promise(() => page.locator('[data-machine-address]').press('Enter'))
            yield* seeAttached(page, '[data-machine-code]')
            yield* Effect.promise(() => page.locator('[data-machine-code]').fill('not-a-real-code'))
            yield* Effect.promise(() => page.locator('[data-machine-pair]').click())
            yield* Effect.promise(() => page.locator('[data-add-machine-dialog]').waitFor({ state: 'detached', timeout: 10_000 }))
            yield* seeAttached(page, '[data-start-pending="failed"]')
            yield* paths.shoot(page, `add-machine-refused-chip-${viewport.name}.png`)
            // The chip opens the form again with the refusal under the fields and the draft in them.
            yield* Effect.promise(() => page.locator('[data-start-pending="failed"]').click())
            yield* seeAttached(page, '[data-machine-error]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-machine-code]').count()), 0, 'no test ran yet: the code field waits for Test')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-machine-address]').inputValue()), kernel)
            yield* paths.shoot(page, `add-machine-refused-${viewport.name}.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
