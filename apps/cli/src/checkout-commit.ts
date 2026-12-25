import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, Path } from 'effect'

/**
 * The commit this command's code is at: stamped into a bundle, read from the checkout otherwise. Two source runs share
 * one build id across commits, so the commit is what says a source server runs older or newer code. `undefined` where git
 * cannot read it (a jj workspace with no git HEAD), which then compares as the same build.
 */
export const checkoutCommit = Effect.gen(function* () {
  const stamped = globalThis.NOTRE_SOURCE_COMMIT
  if (stamped !== undefined) return stamped
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('../../..', import.meta.url))
  const run = yield* captureProcess({ command: 'git', args: ['-C', root, 'rev-parse', 'HEAD'], timeout: '5 seconds', maxBytes: 4096 })

  const commit = run.stdout.trim()
  return run.exitCode === 0 && /^[\da-f]{40,64}$/u.test(commit) ? commit : undefined
}).pipe(Effect.orElseSucceed(() => undefined))
