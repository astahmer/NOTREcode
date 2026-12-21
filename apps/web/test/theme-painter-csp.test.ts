import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
// The production page policy is a constant in the route, not an export: read its source so this test sees the string the
// server sends (`pageSecurityHeaders`), never a copy that can drift.

/**
 * What a third-party theme decoration may reach (themes-v2 T21, T21a). The page loads a plugin's decoration with a
 * `data:` module import (`packages/web-plugin/src/theme-painter.ts`), so the served page policy must allow `data:` in
 * `script-src`. Red-first: if the policy drops `data:`, no installed decoration (Christmas included) can run.
 * It also pins what the policy does NOT contain, so a widening (blob: workers, a wider connect-src) is noticed.
 */

const policy = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const routeSource = yield* fs.readFileString(path.join(import.meta.dirname, '..', '..', '..', 'plugins', 'web-app', 'src', 'route.ts'))
  const block = /const pageSecurityHeaders = \{[\s\S]*?\} as const/u.exec(routeSource)?.[0] ?? ''
  const page = /'content-security-policy':\s*"([^"]+)"/u.exec(block)?.[1]
  if (page === undefined) return yield* Effect.die('web-app route lost `pageSecurityHeaders`: update this test with its new home')

  return new Map(
    page.split(';').map(part => {
      const [name = '', ...sources] = part.trim().split(/\s+/u)
      return [name, sources] as const
    }),
  )
}).pipe(Effect.provide(NodeServices.layer))

/** The sources that govern a worker: `worker-src`, else `child-src`, else `script-src`, else `default-src`. */
const workerSources = (directives: Map<string, ReadonlyArray<string>>) =>
  directives.get('worker-src') ?? directives.get('child-src') ?? directives.get('script-src') ?? directives.get('default-src') ?? []

describe('The served page policy, for a theme decoration from an installed plugin', () => {
  it.effect('lets the page import a data: module (the decoration path)', () =>
    Effect.gen(function* () {
      const directives = yield* policy
      assert.include(directives.get('script-src') ?? [], 'data:')
      assert.include(directives.get('script-src') ?? [], "'self'")
    }),
  )

  it.effect('refuses unsafe script sources', () =>
    Effect.gen(function* () {
      const directives = yield* policy
      const scripts = directives.get('script-src') ?? []
      assert.notInclude(scripts, "'unsafe-eval'")
      assert.notInclude(scripts, "'unsafe-inline'")
      assert.notInclude(scripts, '*')
    }),
  )

  it.effect('has no worker-src, so a blob: worker is refused and a data: worker follows script-src', () =>
    Effect.gen(function* () {
      const directives = yield* policy
      assert.isFalse(directives.has('worker-src'), 'a worker-src was added: update themes-v2 T21 and this test')
      assert.isFalse(directives.has('child-src'))
      assert.notInclude(workerSources(directives), 'blob:', 'a blob: worker cannot start under this policy')
      assert.include(workerSources(directives), 'data:', 'a data: worker is allowed through script-src')
    }),
  )

  it.effect('lets any script on the page, decoration included, fetch the page origin', () =>
    Effect.gen(function* () {
      const directives = yield* policy
      assert.deepEqual(directives.get('connect-src'), ["'self'"], 'a decoration can call the same-origin API; no other host')
    }),
  )
})
