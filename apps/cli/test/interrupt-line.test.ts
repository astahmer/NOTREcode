import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, FileSystem, Option, Path, Schedule, type Scope } from 'effect'
import { interruptLine } from '../src/interrupt-line.ts'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * M52: Ctrl-C on a `notre chat` or `notre -p` whose turn went to this home's `notre serve` leaves the turn running there,
 * yet the first thing the terminal printed was `interrupting…`, the line a turn run here gets right before it is
 * stopped. The line Ctrl-C prints follows where the command's turn is: `detaching…` while a handed turn is watched,
 * `interrupting…` otherwise, and the choice ends with the command, so the next one in the process starts from it.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const eventually = <A, E, R>(read: Effect.Effect<A | undefined, E, R>, message: string, timeout: Duration.Input = '60 seconds') =>
  read.pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: (value): value is A => value !== undefined }),
    Effect.timeoutOption(timeout),
    Effect.flatMap(found => (Option.isSome(found) && found.value !== undefined ? Effect.succeed(found.value) : Effect.fail(new Error(message)))),
  )

describe('the line Ctrl-C prints', () => {
  live(
    'says detaching while a handed turn is watched, and interrupting for a turn run here',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const gate = path.join(dirs.root, 'gate')
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const script = path.join(dirs.root, 'turns.json')
        yield* fs.writeFileString(
          script,
          JSON.stringify([
            {
              match: 'outlive-me',
              toolCalls: [
                { name: 'shell_run', params: { command: `until [ -f '${gate}' ] || [ ! -d '${path.dirname(gate)}' ]; do sleep 0.1; done; echo released` } },
              ],
            },
            { match: 'outlive-me', text: ['Outlived the command.'] },
            { match: 'local-me', text: ['Answered here.'] },
          ]),
        )
        const env = { NOTRECODE_SCRIPTED_MODEL: script }
        assert.match(interruptLine.text(), /^stopping…/u, 'before any command')

        const serve = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        yield* serve.nextLine
        yield* Effect.addFinalizer(() => serve.stop)
        const headless = yield* startCli({ home: dirs.home, project: dirs.project, args: ['-p', 'outlive-me'], env })
        yield* eventually(
          Effect.map(headless.stderr, text => (text.includes('[handed to notre serve') ? true : undefined)),
          'the command never handed its turn to the serve',
        )
        assert.match(interruptLine.text(), /^detaching… \(Ctrl-C again to quit now\)$/u, 'while the handed turn is watched')
        yield* headless.stop
        yield* fs.writeFileString(gate, '')
        assert.match(interruptLine.text(), /^stopping…/u, 'once that command ended')

        const local = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'local-me', '--local'], env })
        assert.isTrue(local.success, local.output)
        assert.match(interruptLine.text(), /^stopping…/u, 'a --local turn never changed it')
      }),
    240_000,
  )
})
