import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

/**
 * The REPL prompt shows `notre a5409c7d ›`: the first 8 characters of the thread id. Every command that takes a thread
 * id reads that prefix, so the id a person sees on screen is one they can paste (QA 2026-11-26, B10.2).
 */
describe('the 8-character thread id the prompt shows', () => {
  it.live(
    'threads show reads it and still prints the thread and its messages',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const created = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'new', 'Prefix me'] })
        assert.isTrue(created.success, created.output)
        const id = created.stdout.trim().split('\n')[0] ?? ''
        assert.match(id, /^[0-9a-f-]{36}$/u, created.stdout)

        const sent = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'send', id, 'hello from the prefix'] })
        assert.isTrue(sent.success, sent.output)

        const shown = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'show', id.slice(0, 8)] })
        assert.isTrue(shown.success, shown.output)
        assert.include(shown.stdout, id)
        assert.include(shown.stdout, 'hello from the prefix')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Three in-process CLI boots, each opening the runtime and its SQLite home.
    30_000,
  )
})
