import { ConfigLayers, loadInstallation, runtimePaths } from '@notrecode/runtime/config'
import { makeProjectTrust } from '@notrecode/runtime/trust'
import { Effect } from 'effect'
import * as Digest from 'effect/crypto/Digest'

/**
 * The effective configuration the files on disk hold, read without booting a runtime: the installation's `config.json`,
 * and the project's own only when the project is trusted (an untrusted project's file is never read). A one-shot boot
 * decides its plugin loading from it; a remote call reads its server's address and token from it. `projectFile` is the
 * project's own document as written, `{}` when it has none or is not trusted: what a turn handed to another folder's
 * `notre serve` would no longer read.
 */
export const diskConfig = Effect.fn('cli disk config')(function* (options: { readonly project: string }) {
  const paths = yield* runtimePaths({ project: options.project })
  const installation = yield* loadInstallation({ home: paths.home })
  const trust = yield* makeProjectTrust({
    home: paths.home,
    policy: { default: installation.value.trust?.default ?? 'ask', reaskOnChange: installation.value.trust?.reaskOnChange ?? true },
  }).pipe(Effect.provide(Digest.layerWebCrypto))
  const report = paths.project === null ? null : yield* trust.status(paths.project)
  const loaded = yield* ConfigLayers.load({ project: options.project, installation, includeProject: report === null || report.status === 'trusted' })

  return { home: paths.home, config: loaded.config, projectFile: loaded.project?.raw ?? {} }
})
