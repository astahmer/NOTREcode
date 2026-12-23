import { repositoryRootOf } from '@notrecode/kernel-test/repository-root'
import { Effect, Path } from 'effect'

/**
 * The checkout's own CLI entry points a plugin test spawns: the repository root, the CLI app directory, its source
 * entry and the test boot module. Located from the repository this package sits in, never through a package dependency,
 * so a plugin test runs the real binary without a dependency on the app (G6) or a cross-root import (G12).
 */
export const checkout = Effect.gen(function* () {
  const path = yield* Path.Path
  const root = yield* Effect.orDie(repositoryRootOf(import.meta.url))
  const cli = path.join(root, 'apps', 'cli')

  return {
    root,
    cli,
    cliMain: path.join(cli, 'src', 'main.ts'),
    boot: path.join(cli, 'test', 'cli-boot.ts'),
    /** One plugin's package directory, for a test that points a fixture or a plugin file at another plugin's checkout. */
    plugin: (id: string) => path.join(root, 'plugins', id),
  }
})
