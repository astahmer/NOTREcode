import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const Created = Schema.Struct({ id: Schema.String })

/**
 * `notre multiplayer exposure` draws seven columns, two of which (when it expires, the row id) are never cut. Piped, the
 * CLI lays a table out at 80 columns, so the five prose columns shared about eleven characters and each read as one or
 * two letters: `notre multiplayer exposure | less` said nothing (M56 review). Piped, it now prints one block per row with
 * every cell whole; on a terminal it stays the table, at the terminal's own width.
 */
describe('notre multiplayer exposure piped and on a terminal', () => {
  live(
    'a pipe gets one block per shared thing, every cell whole; a terminal keeps the table',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        // A home that shares, with multiplayer and public pages switched on as the owner's own installation has them.
        const builtin = { multiplayer: { enabled: true }, 'share-links': { enabled: true } }
        const path = yield* Path.Path
        yield* dirs.writeFile(path.join(dirs.home, 'config.json'), `${JSON.stringify({ sharing: true, plugins: { builtin } })}\n`)
        const notre = (args: ReadonlyArray<string>, terminal?: { readonly columns: number }) =>
          runCliIn({ home: dirs.home, project: dirs.project, args, terminal: terminal !== undefined, columns: terminal?.columns })
        // The sharer's name makes the "shared by" cell prose too, as on the owner's own server: five prose columns.
        const named = yield* notre(['ops', 'run', 'participants.set', '{"name":"Josselin Liebe"}'])
        assert.isTrue(named.success, named.output)
        const created = yield* notre(['ops', 'run', 'threads.create', '{"title":"Release notes for the spring launch"}', '--json'])
        assert.isTrue(created.success, created.output)
        const thread = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(created.stdout).id
        const shared = yield* notre(['ops', 'run', 'shareLinks.create', JSON.stringify({ thread })])
        assert.isTrue(shared.success, shared.output)

        const piped = yield* notre(['multiplayer', 'exposure'])
        assert.isTrue(piped.success, piped.output)
        const lines = piped.stdout.split('\n')
        assert.include(lines, 'kind       public-page', piped.output)
        assert.include(lines, 'shared by  Josselin Liebe · local')
        assert.include(lines, 'thread     Release notes for the spring launch', 'the title is whole')
        assert.include(lines, 'audience   Anyone with the link')
        assert.isTrue(
          lines.some(line => /^id {9}\S+$/u.test(line)),
          'the id stays on its own line, to copy into `notre multiplayer revoke`',
        )
        assert.notInclude(piped.stdout, '…', 'nothing is cut in a pipe')
        assert.match(piped.stdout, /^1 shared · revoke one with `notre multiplayer revoke <kind> <id> --yes`$/mu)

        // A terminal keeps the aligned table at its own width: its header, then one line per row.
        const drawn = yield* notre(['multiplayer', 'exposure'], { columns: 200 })
        assert.isTrue(drawn.success, drawn.output)
        assert.match(drawn.stdout, /^kind\s+thread\s+shared by\s+audience\s+role\s+expires\s+id$/mu)
        assert.notInclude(drawn.stdout.split('\n'), 'kind       public-page')
      }),
    // Four in-process boots of the team profile.
    120_000,
  )
})
