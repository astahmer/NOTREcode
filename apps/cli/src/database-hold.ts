import { type HeldStep, HeldSteps } from '@notrecode/storage'
import { Cause, Config, Effect, FileSystem, Option } from 'effect'
import { diskConfig } from './disk-config.ts'
import { cliErrors } from './errors.ts'
import { installationHome, served } from './served.ts'

/**
 * Whether the live server of `home` has another database file open than a command of `project` opens: `sqlite` was changed
 * and the server has not restarted yet. Its steps reach nothing that server reads. Anything unknown (a server that is
 * still starting or recorded no file, a config that does not load) counts as the same file.
 */
const onAnotherFile = Effect.fn('database hold other file')(
  function* (options: { readonly home: string; readonly project: string }) {
    const fs = yield* FileSystem.FileSystem
    const record = yield* served.recorded(options.home)
    const pid = yield* served.holder(options.home)
    // During a takeover the record still names the server that leaves, not the one whose pid is in the lock.
    if (Option.isNone(record) || record.value.sqlite === undefined || !Option.contains(pid, record.value.pid)) return false
    const theirs = yield* fs.realPath(record.value.sqlite)
    const { config } = yield* diskConfig({ project: options.project })
    // Compared as real paths, for one file can be reached through a link; one that is not there yet is not the server's.
    if (!(yield* fs.exists(config.sqlite))) return true

    return (yield* fs.realPath(config.sqlite)) !== theirs
  },
  Effect.orElseSucceed(() => false),
)

/** The list for the steps this process must not run (`HeldSteps`); `undefined` when no live server has its database open. */
const beside = Effect.fn('database hold beside')(function* (project: string) {
  const home = yield* Effect.option(installationHome)
  const live = Option.isSome(home) && (yield* served.heldLive(home.value)) && !(yield* onAnotherFile({ home: home.value, project }))

  return live ? new Array<HeldStep>() : undefined
})

/**
 * The one way on. An agent does not restart the server the others work on: its tools run there already. The thread in
 * the shell is enough to choose words by, the rights of the call do not depend on it.
 */
const wayOn = Config.option(Config.String('NOTRE_THREAD_ID')).pipe(
  Effect.orElseSucceed(() => Option.none<string>()),
  Effect.map(
    Option.match({
      onNone: () => 'Run `notre serve --restart` to bring the server to this version, then run this command again.',
      onSome: () => 'Agents do not restart the server: use the notrecode MCP tool for this, or retry after the server has restarted by itself.',
    }),
  ),
)

/** Fails when a boot left steps in the list: their plugins, guards included, are missing from that kernel. */
const refuse = (held: ReadonlyArray<HeldStep> | undefined) =>
  held === undefined
    ? Effect.void
    : Effect.suspend(() =>
        held.length === 0
          ? Effect.void
          : Effect.flatMap(wayOn, hint =>
              Effect.fail(
                cliErrors.failure(
                  'the running notre server was started with another version or other plugins, and this command needs database changes that server does not know; nothing was changed',
                  hint,
                ),
              ),
            ),
      )

/**
 * Runs a boot with the list set. A boot can also end on what a left-out plugin was needed for, and a store that migrates
 * on first use meets its step inside the call: either way the person reads the held step, not its consequence.
 */
const under =
  (held: Array<HeldStep> | undefined) =>
  <A, E, R>(boot: Effect.Effect<A, E, R>) =>
    boot.pipe(
      Effect.provideService(HeldSteps, held),
      Effect.catchCause(cause => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.andThen(refuse(held), Effect.failCause(cause)))),
    )

export const databaseHold = { beside, refuse, under }
