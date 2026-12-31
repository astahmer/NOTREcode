import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { fill, platform, pressKey, seeAttached, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Add a machine in the Fleet panel (owner round 29, item 7): the join command with its copy icon, and the tailnet's
 * online computers the fleet does not know yet, each with Set up (Tailscale's Machines list, Coder's add flow). A fake
 * `tailscale` on PATH prints the synthetic tailnet the tailscale plugin's own tests use (`box-a.tail0000.ts.net`).
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true },
]
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** A `tailscale` that answers `status --json` with the fixture, as the real one does. */
const fakeTailscaleOnPath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const status = yield* fs.readFileString(yield* path.fromFileUrl(new URL('../../../plugins/tailscale/test/fixtures/status.json', import.meta.url)))
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'fake-tailscale-' })
  const statusFile = path.join(bin, 'status.json')
  yield* fs.writeFileString(statusFile, status)
  const program = path.join(bin, 'tailscale')
  yield* fs.writeFileString(program, `#!/bin/sh\n[ "$1" = "status" ] && cat '${statusFile}'\nexit 0\n`)
  yield* fs.chmod(program, 0o755)

  return bin
})

const openFleet = (page: Page) =>
  Effect.gen(function* () {
    yield* seeAttached(page, '#connection[data-status="connected"]')
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open Fleet')
    const row = '#palette-list [data-value="action:panel.open:fleet.machines"]'
    yield* seeVisible(page, row, 30_000)
    yield* Effect.promise(() => page.locator(row).first().click())
    yield* seeVisible(page, '[data-fleet-add]', 30_000)
  })

describe('fleet: Add a machine', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the join command with a copy icon and the tailnet computers to set up, on a desk and a phone',
      () =>
        Effect.gen(function* () {
          const bin = yield* fakeTailscaleOnPath
          const pathVariable = Option.getOrElse(yield* Config.option(Config.String('PATH')), () => '/usr/bin:/bin')
          const { paths, open, pageErrors } = yield* openLiveSession('[]', { env: { NOTRECODE_WEB_ENABLE: 'fleet,tailscale', PATH: `${bin}:${pathVariable}` } })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openFleet(page)
            yield* Effect.promise(() => page.locator('[data-fleet-add]').click())
            yield* seeVisible(page, '[data-fleet-join-copy]', 30_000)
            yield* seeVisible(page, '[data-fleet-candidate="box-b"]', 30_000)
            const names = yield* Effect.promise(() =>
              page.locator('[data-fleet-candidate]').evaluateAll(rows => rows.map(row => row.getAttribute('data-fleet-candidate'))),
            )
            assert.deepStrictEqual(names, ['box-b', 'box-c'], 'online computers only: the phone and this machine are left out')
            yield* Effect.promise(() => page.locator('[data-fleet-setup="box-b"]').click())
            yield* seeVisible(page, '[data-fleet-join-target="box-b"]', 10_000)
            yield* paths.shoot(page, `fleet-add-machine-${viewport.name}.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
