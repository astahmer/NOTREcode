import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema, type Scope } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const script = JSON.stringify([{ text: ['Release notes outline ready.'] }])

const Threads = Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String })) }))
const GoalJson = Schema.fromJsonString(Schema.Struct({ id: Schema.String, phase: Schema.String, triggerId: Schema.String }))
const Identified = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

describe('notre goals', () => {
  live(
    'create, show, pause, a second goal refused, block, extend refused, complete with evidence, list: one recorded session',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const scriptFile = yield* withScript(dirs, script)
        const transcript: Array<string> = []
        const ids: Array<readonly [string, string]> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args, env: scriptFile })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })

        const chat = yield* notre(['chat', 'new', 'Draft the release notes'])
        assert.isTrue(chat.success, chat.output)
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['threads', 'list', '--json'] })
        const thread = (yield* Schema.decodeUnknownEffect(Threads)(listed.stdout)).threads[0]?.id ?? ''
        ids.push([thread, '<thread>'])

        const none = yield* notre(['goals', 'show', thread])
        assert.include(none.stdout, 'no goal on this thread')

        const created = yield* notre(['goals', 'create', thread, '--objective', 'Ship the release notes.', '--max-rounds', '5', '--no-start'])
        assert.isTrue(created.success, created.output)
        assert.match(created.stdout, /^goal \S+ · active · round 0\/5/)
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['goals', 'show', thread, '--json'] })
        const goal = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ goal: Schema.Unknown })))(json.stdout).pipe(
          Effect.flatMap(parsed => Schema.decodeUnknownEffect(GoalJson)(JSON.stringify(parsed.goal))),
        )
        ids.push([goal.triggerId, '<trigger>'], [goal.id, '<goal>'])

        const second = yield* notre(['goals', 'create', thread, '--objective', 'Something else.', '--no-start'])
        assert.include(second.failure?.message, 'already has active goal')

        const paused = yield* notre(['goals', 'pause', goal.id, '--reason', 'waiting for the changelog owner'])
        assert.include(paused.stdout, '· paused ·')
        assert.include(paused.stdout, 'user: waiting for the changelog owner')

        const extend = yield* notre(['goals', 'extend', goal.id, '--rounds', '3', '--justification', 'a paused goal is resumed, not extended'])
        assert.include(extend.failure?.message, 'is paused')

        const completed = yield* notre(['goals', 'complete', goal.id, '--evidence', 'notes merged in docs/releases/0.4.md; links checked'])
        assert.include(completed.stdout, '· complete ·')
        assert.include(completed.stdout, 'evidence: notes merged in docs/releases/0.4.md; links checked')

        const blockDone = yield* notre(['goals', 'block', goal.id, '--reason', 'the release was cancelled by legal'])
        assert.include(blockDone.failure?.message, 'is complete, not active')

        const shown = yield* notre(['goals', 'show', thread])
        assert.include(shown.stdout, 'created\tlocal\tShip the release notes.')
        assert.include(shown.stdout, 'completed\tlocal')
        yield* notre(['goals', 'list'])
        yield* notre(['triggers', 'list'])

        let text = transcript.join('\n')
        for (const [value, placeholder] of ids) text = text.replaceAll(value, placeholder)
        text = text
          .replaceAll(goal.id.slice(0, 8), '<goal8>')
          .replaceAll(/run [0-9a-f-]{36}/g, 'run <run>')
          .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'goals-session',
          command: 'notre goals … (one session: create, show, pause, refusals, complete with evidence, history, list)',
          text,
          replace: [[dirs.root, '<tmp>']],
        })
      }),
    // Each of the ~12 commands boots a runtime (config, SQLite, scripted model) on a temp home.
    60_000,
  )
})

/**
 * A goal's phase is the state verb a person acts on, and only some phases leave something to run: a paused goal is one
 * command from continuing (`goals.resume`), a complete one is finished. An empty, scoped list is not a dead end either:
 * it names the route that starts one, with the thread the filter already named.
 */
describe('notre goals and notre plans: one next step per state', () => {
  live(
    'a paused goal names its resume, a completed one names none, and an empty scope names the create and start route',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const env = yield* withScript(dirs, script)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const thread = yield* notre(['threads', 'new', 'ship the notes', '--json'])
        assert.isTrue(thread.success, thread.output)
        const { id: threadId } = yield* Schema.decodeUnknownEffect(Identified)(thread.stdout)
        const created = yield* notre(['goals', 'create', threadId, '--objective', 'Ship the release notes.', '--no-start', '--json'])
        assert.isTrue(created.success, created.output)
        const goal = yield* Schema.decodeUnknownEffect(Identified)(created.stdout)

        const paused = yield* notre(['goals', 'pause', goal.id, '--reason', 'waiting for the changelog owner'])
        assert.isTrue(paused.success, paused.output)
        // A hint is a diagnostic: it goes to stderr, so a script parsing stdout sees the goal and nothing else.
        assert.include(paused.stderr, '`notre goals resume ' + goal.id + '`', 'a paused goal says how to continue it')
        assert.notInclude(paused.stdout, 'notre goals resume', 'and never in the result a script reads')

        const completed = yield* notre(['goals', 'complete', goal.id, '--evidence', 'notes merged in docs/releases/0.4.md; links checked'])
        assert.isTrue(completed.success, completed.output)
        assert.notInclude(completed.output, 'notre goals resume', 'a complete goal has nothing left to resume')

        // A thread with no goal and no plan: the empty list is the place a person learns what starts one.
        const empty = yield* notre(['threads', 'new', 'nothing yet', '--json'])
        assert.isTrue(empty.success, empty.output)
        const other = (yield* Schema.decodeUnknownEffect(Identified)(empty.stdout)).id
        const goals = yield* notre(['goals', 'list', '--thread', other])
        assert.include(goals.stdout, '`notre goals create ' + other + ' --objective', 'the empty scope names the create route for that thread')
        const plans = yield* notre(['plans', 'list', '--thread', other])
        assert.isTrue(plans.success, plans.output)
        assert.include(plans.stdout, '`notre plans start ' + other + '`', 'and so does the plan list')
      }),
    // Six CLI boots on one scratch home, all reads and one-off mutations.
    60_000,
  )
})
