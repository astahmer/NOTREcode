import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { program } from '../src/landing-ledger-main.ts'
import { WorkStamp } from '../src/work-stamp.ts'
import { always, type Answering, answeredPrograms, memoryHistory } from './answered-programs.ts'
import { callProgram } from './call-program.ts'

/**
 * WH25 through the queue CLI: `landq.sh enqueue <branch> --by thread-<id>` reads the work that thread is linked to and
 * leaves it beside the ledger, as `landing.enqueue` does, so the lander stamps `Work-Item` on each revision that names
 * none. `LANDQ_WORK_LINKS` stands in for `notre workstream thread --remote`: a command that prints the thread's links,
 * which the queue starts through `sh`.
 */

const message = 'feat: b\n\nChangelog: none'

const queueLine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-work-' })
  const history = yield* memoryHistory({ root, origin: false })
  const main = yield* history.commit({ files: { 'a.txt': 'a\n' }, message: 'a' })
  yield* history.push('main', main)
  yield* history.push('l-line', yield* history.commit({ parent: main, files: { 'b.txt': 'b\n' }, message }))
  const conf = path.join(root, 'landq.conf')
  yield* fs.writeFileString(
    conf,
    [`fleet=${root}`, `state=${path.join(root, 'state')}`, `repo=${history.repo}`, 'host host-a,config=/h/lander.conf,cmd=bash /h/land-git.sh', ''].join('\n'),
  )
  const asked: Array<string> = []
  // Prints the links of the thread it is asked about, and records which one that was.
  const links: Answering = ({ args }) =>
    Effect.sync(() => {
      asked.push(args.slice(1).join(' '))

      return {
        stdout:
          '{"threadId":"t","nodes":[{"id":"aaaa0001","relation":"worked-on"},{"id":"bbbb0002","relation":"written-in"},{"id":"ws-not-an-id","relation":"worked-on"}]}\n',
      }
    })
  // `LANDQ_NO_START=1`: a consumer started here would write its log and state into this test's temp root.
  const enqueue = (input: { readonly by: string; readonly sh: Answering }) =>
    Effect.flatMap(answeredPrograms({ ...history.programs, sh: input.sh }), spawner =>
      callProgram(program.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)), {
        args: ['--conf', conf, 'enqueue', 'l-line', '--by', input.by],
        env: { LANDQ_WORK_LINKS: 'links', LANDQ_NO_START: '1' },
      }),
    )
  const sidecar = WorkStamp.file({ join: path.join, directory: path.join(root, 'landq'), branch: 'l-line' })

  return { asked, links, enqueue, sidecar }
})

describe('landq.sh enqueue stamps the queuing thread’s work', () => {
  it.live('leaves the linked ids for the lander, which adds Work-Item to the revision that names none', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const t = yield* queueLine
      const ran = yield* t.enqueue({ by: 'thread-0b952ad3', sh: t.links })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.match(ran.stdout, /^QUEUED \d+ l-line$/mu)
      assert.deepStrictEqual(t.asked, ['links "$1" sh 0b952ad3'], 'the thread named by --by')
      const items = WorkStamp.read(yield* fs.readFileString(t.sidecar))
      assert.deepStrictEqual(items, ['aaaa0001'], 'not the ask that was only written in the thread')
      // What the lander writes while it replays the line (carry-change-ids): the commit now names its work.
      assert.match(WorkStamp.stamp(message, items), /^Changelog: none\nWork-Item: aaaa0001$/mu)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('queues the line unstamped, with a warning, when the links cannot be read', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const t = yield* queueLine
      const ran = yield* t.enqueue({ by: 'thread-0b952ad3', sh: always({ code: 1 }) })
      assert.strictEqual(ran.code, 0, ran.stderr)
      assert.match(ran.stdout, /^QUEUED \d+ l-line$/mu)
      assert.include(ran.stdout, '1 of 1 revisions of l-line name no work')
      assert.isFalse(yield* fs.exists(t.sidecar))
      const other = yield* t.enqueue({ by: 'astahmer', sh: t.links })
      assert.strictEqual(other.code, 0, other.stderr)
      assert.isFalse(yield* fs.exists(t.sidecar), 'no thread queued it, so nothing to stamp')
      assert.deepStrictEqual(t.asked, [], 'and nobody is asked for its links')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
