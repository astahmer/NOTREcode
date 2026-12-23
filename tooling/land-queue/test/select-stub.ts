import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Schema, Stdio } from 'effect'
import { Related } from '../../../plugins/project-checks/src/related.ts'
import { budgeted } from '../../../plugins/project-checks/src/test-budget.ts'
import { TestSelectCore } from '../../../plugins/project-checks/src/test-select.ts'

/**
 * `select-stub.ts <checkout> <case.json> <selector flags>`: the real budget and the real `--related` filter over a
 * selection given as data, for `floor-early-stub.sh`: a scratch checkout has no Vitest record to select from. It cuts by
 * the `--budget`, `--max-file`, `--red-before` and `--related` the lander passes, in the order `test-select` does.
 */
const Case = Schema.fromJsonString(
  Schema.Struct({
    changed: Schema.Array(Schema.String),
    why: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    loaded: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    seconds: Schema.Record(Schema.String, Schema.Number),
  }),
)

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const [root = '', file = '', ...flags] = yield* (yield* Stdio.Stdio).args
  const given = yield* Schema.decodeEffect(Case)(yield* fs.readFileString(file))
  const after = (flag: string) => flags[flags.indexOf(flag) + 1] ?? ''
  const files = Object.keys(given.why).sort()
  const seconds = new Map(Object.entries(given.seconds))
  const cut = yield* budgeted({
    selection: { _tag: 'Selected', files, recorded: files.length, unrecorded: [], why: given.why },
    redBefore: new Set(flags.includes('--red-before') ? (yield* fs.readFileString(after('--red-before'))).split('\n') : []),
    changed: given.changed,
    durations: { seconds, unknownSeconds: 3 },
    budgetSeconds: Number(after('--budget')),
    maxFileSeconds: Number(after('--max-file')),
    fileOverheadSeconds: 0,
    text: test => Effect.orElseSucceed(fs.readFileString(`${root}/${test}`), () => ''),
  })
  const selection = flags.includes('--related')
    ? yield* Related.withoutUnrelated({
        root,
        selection: cut,
        loaded: new Map(Object.entries(given.loaded)),
        before: TestSelectCore.textAt({ root, base: 'HEAD', jj: false }),
        secondsOf: test => seconds.get(test) ?? 3,
      })
    : cut
  yield* Console.log(JSON.stringify(selection))
})

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
