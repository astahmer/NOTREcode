import { openStorage } from '@notrecode/storage'
import { sqliteDriver } from '@notrecode/storage-sqlite'
import { Effect, Layer } from 'effect'
import { distributionBuiltins, enabledBuiltinIds } from './builtins.ts'
import { loadConfig, runtimePaths } from './config.ts'
import { resolveSharing } from './sharing.ts'

/**
 * Whether this home shares, and which built-ins a boot of it composes, read the way the boot reads them (`profiles.ts`)
 * but without booting: the files, the kept answer, then a read-only look at the database and the people switches, writing nothing. The CLI's pre-boot guard asks this before it
 * refuses a people command on a solo home, so the refusal names `notre sharing start` and never disagrees with the boot.
 */
export const homeSharing = Effect.fn('home sharing')(function* (options: { readonly project?: string | undefined } = {}) {
  const paths = yield* runtimePaths({ project: options.project })
  const config = yield* loadConfig({ project: options.project })
  const catalog = yield* distributionBuiltins({ home: paths.home })
  const sharing = yield* resolveSharing({
    catalog,
    config,
    installation: yield* loadConfig({ project: null }),
    home: paths.home,
    // Read-only: the boot keeps what the database said, never a CLI command that only asks.
    keep: false,
    database: Layer.unwrap(openStorage({ drivers: [sqliteDriver], filename: config.sqlite, settings: config.storage, readonly: true })),
  })

  return { sharing, enabled: enabledBuiltinIds({ builtins: catalog, config: { ...config, sharing: sharing.on } }) }
})
