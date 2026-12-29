import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Schema, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { StateStore } from './state-store.ts'

/** `node --run state -- <bootstrap|teardown> <the store's name>`: Alchemy's command, on NOTREcode's own store only. */

class StateStoreFailed extends Schema.TaggedError<StateStoreFailed>()('StateStoreFailed', { message: Schema.String }) {}

const program = Effect.gen(function* () {
  const command = StateStore.commandOf(yield* (yield* Stdio.Stdio).args)
  if (command._tag === 'Refuse') return yield* new StateStoreFailed({ message: command.said })

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  // The terminal is handed over: Alchemy asks its questions there.
  const code = yield* spawner.exitCode(ChildProcess.make('alchemy', command.args, { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }))
  if (Number(code) !== 0) return yield* new StateStoreFailed({ message: `Alchemy ended with exit ${String(code)}: its own output is above.` })
})

program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
