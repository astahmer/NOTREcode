import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeOwners } from '@notrecode/leftovers/owners'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { makeAttention } from './attention.ts'
import { Process, processesShutdown, supervisorOperations } from './contracts.ts'
import { processLeftovers } from './leftovers.ts'
import { makeSupervisorClient, type SupervisorClientOptions } from './supervisor/client.ts'

/** A shutdown waits for every process's grace and the supervisor's exit, longer than a plain control request. */
const shutdownTimeoutMs = 30_000

/** What `plugins.disable` answers, as far as this plugin reads and extends it. */
interface DisableResult {
  readonly followUps?: ReadonlyArray<{ readonly plugin: string; readonly message: string; readonly next: string }>
}

const plural = (count: number) => (count === 1 ? '1 process keeps' : `${count} processes keep`)

/**
 * The supervisor's lifetime, apart from the `processes` plugin that starts and reads what it runs. A supervisor and its
 * processes outlive that plugin on purpose (a reload or a restart reattaches), so disabling it must leave a way to see
 * and stop them: this plugin keeps `processes.shutdown` and the `process` leftovers kind, and `plugins.disable processes`
 * answers how many processes keep running and the command that stops them. It never starts a supervisor to answer.
 */
export const processesSupervisorPlugin = (options: Pick<SupervisorClientOptions, 'home' | 'requestTimeoutMs' | 'spawnTimeoutMs' | 'command'>) =>
  definePlugin({
    id: 'processes-supervisor',
    version: '0.1.0',
    operations: supervisorOperations,
    setup: Effect.gen(function* () {
      const client = yield* makeSupervisorClient(options)
      const owners = makeOwners({ fs: yield* FileSystem.FileSystem, path: yield* Path.Path, home: options.home })
      const attention = yield* makeAttention({ home: options.home })

      return [
        contribute(processesShutdown).impl({
          name: 'supervisor',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              // Every process leaves with the supervisor, so every notification cursor goes too. Never start one to stop it.
              const listed = (yield* client.attach)
                ? yield* client.call({ op: 'list', input: {}, output: Schema.Array(Process) }).pipe(Effect.orElseSucceed((): ReadonlyArray<Process> => []))
                : []
              yield* Effect.forEach(listed, each => attention.forget(each.name), { discard: true })
              return yield* client.shutdown(shutdownTimeoutMs)
            }).pipe(Effect.withSpan('processes shutdown')),
        }),
        ...processLeftovers({ owners, client, attention }),
        // Declared by id: `@notrecode/plugin-manager` reaches this package through the runtime, so its contract cannot be imported.
        contributeEach({
          select: operation => operation.id === 'plugins.disable',
          build: () => ({
            phase: 'finalize',
            name: 'processes-still-running',
            map: (result: DisableResult, input: { readonly id: string }) =>
              Effect.gen(function* () {
                if (input.id !== 'processes') return result
                const running = yield* client.running

                if (running === 0) return result
                const followUp = {
                  plugin: 'processes',
                  message: `${plural(running)} running under the supervisor; with processes disabled nothing shows or restarts them.`,
                  next: 'notre processes shutdown --yes',
                }
                return { ...result, followUps: [...(result.followUps ?? []), followUp] }
              }),
          }),
        }),
      ]
    }),
  })
