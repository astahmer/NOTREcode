import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { KernelClient } from '@notrecode/web-plugin/client'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Effect, FileSystem, Option, Path, Queue, Schedule, Schema, Stream } from 'effect'
import { installationFetchUpdates } from '../src/contracts.ts'
import { Sources } from '../src/sources.ts'
import { updatePanel } from '../src/ui-metadata.ts'
import { scratch, session } from './harness.ts'

/**
 * An idle page read `installation.updates` every 30 s for the Update NOTREcode rail badge (11 reads in a 5-minute
 * recording), because nothing said when the checkout's view of its remote moved. `installation.watch` says so: a fetch
 * through the kernel, and a `git fetch` another workspace of the same repository runs, each make the badge read again.
 */

/** The page's connection over a real kernel, as the web transport answers it. */
const pageClient = (kernel: KernelShape): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) => kernel.invoke(operation, input),
  invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
  stream: (operation, input) =>
    Stream.unwrap(
      Effect.map(Effect.orDie(Schema.encodeEffect(operation.input)(input)), encoded =>
        kernel.streamEncoded(operation.id, encoded).pipe(
          Stream.mapEffect(value => Schema.decodeUnknownEffect(operation.output)(value)),
          Stream.orDie,
        ),
      ),
    ),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Sources.runCommand({
    command: 'git',
    args: ['-c', 'user.name=Ada', '-c', 'user.email=ada@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    cwd,
    hint: 'git is required for this test',
  })

const Behind = Schema.Struct({ behind: Schema.Int })
const decodeBehind = Schema.decodeUnknownOption(Behind)

describe('installation.watch', () => {
  it.live(
    'the Update badge reads again when the checkout fetches, through the kernel or from another workspace, with no poll',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, home } = yield* scratch
        const origin = path.join(root, 'origin')
        const checkout = path.join(root, 'checkout')
        yield* fs.makeDirectory(origin)
        yield* git(origin, 'init', '--quiet', '--initial-branch=main')
        let revisions = 0
        const land = Effect.gen(function* () {
          revisions += 1
          yield* fs.writeFileString(path.join(origin, `file-${revisions}.txt`), `${revisions}\n`)
          yield* git(origin, 'add', '.')
          yield* git(origin, 'commit', '--quiet', '-m', `feat: revision ${revisions}`)
        })
        yield* land
        yield* git(root, 'clone', '--quiet', origin, checkout)
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { 'plugin-manager': { config: { updates: { checkout } } } } } }),
        )

        yield* session({
          home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const behinds = yield* Queue.unbounded<number>()
            yield* Effect.forkScoped(
              Stream.runForEach(queryAnswers(updatePanel.badge), answer =>
                Option.match(decodeBehind(answer), { onNone: () => Effect.void, onSome: status => Queue.offer(behinds, status.behind) }),
              ).pipe(Effect.provideService(KernelClient, pageClient(kernel))),
            )
            const reaches = (behind: number) =>
              Queue.take(behinds).pipe(Effect.repeat({ until: (seen: number) => seen >= behind }), Effect.timeout('10 seconds'))
            yield* reaches(0)
            // The subscription goes live a few turns after the first read: a fetch before that is no change it could miss.
            const fetchedElsewhere = Effect.andThen(land, git(checkout, 'fetch', '--quiet', 'origin'))
            yield* Effect.raceFirst(reaches(1), Effect.repeat(fetchedElsewhere, Schedule.spaced('250 millis')))
            // A repository shared by many workspaces moves refs the badge never reads, all the time: jj's keep refs, other
            // bookmarks, other remote branches. None of them is a reason to read the badge again.
            const quiet = Queue.take(behinds).pipe(Effect.timeout('1 second'), Effect.option)
            yield* Effect.repeat(quiet, { until: Option.isNone })
            const head = (yield* git(checkout, 'rev-parse', 'HEAD')).trim()
            for (const ref of ['refs/jj/keep/elsewhere', 'refs/heads/elsewhere', 'refs/remotes/origin/elsewhere']) yield* git(checkout, 'update-ref', ref, head)
            // jj rewrites HEAD to the same commit on every operation in any workspace of a colocated repository.
            yield* git(checkout, 'update-ref', '--no-deref', 'HEAD', head)
            assert.isTrue(Option.isNone(yield* quiet), 'no read after refs the badge does not depend on moved')
            yield* land
            yield* kernel.invoke(installationFetchUpdates, {})
            // Every revision but the one the checkout was cloned at is incoming.
            const behind = yield* reaches(revisions - 1)
            assert.strictEqual(behind, revisions - 1)
          }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
