import { Effect, Schema } from 'effect'
import { cliBootModule } from './boot-module.ts'
import type { CliBoot } from './boot.ts'

class CliBootNotRegistered extends Schema.TaggedError<CliBootNotRegistered>()('CliBootNotRegistered', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const missing = (message: string) =>
  new CliBootNotRegistered({
    message,
    hint: 'Name the module that calls `registerCliBoot` in a Vitest setup file: `cliBootModule.load = () => import(<that module>)`. This repository does it in `apps/cli/test/register-cli-boot.ts`.',
  })

let registered: CliBoot | undefined

/** The CLI boot a repository registers once, before a test drives a command. */
export const registerCliBoot = (candidate: CliBoot): void => {
  registered = candidate
}

/** The registered boot. The module that registers it loads on first use, so a test that runs no command never loads the CLI. */
export const cliBoot: Effect.Effect<CliBoot> = Effect.gen(function* () {
  if (registered !== undefined) return registered
  const load = cliBootModule.load
  if (load === undefined) return yield* Effect.die(missing('no CLI boot is registered for this test run'))
  yield* Effect.tryPromise({ try: load, catch: cause => missing(`the CLI boot of this test run does not load: ${String(cause)}`) }).pipe(Effect.orDie)
  if (registered === undefined) return yield* Effect.die(missing('the CLI boot module of this test run registered nothing'))

  return registered
})
