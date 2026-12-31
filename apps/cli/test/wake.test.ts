import * as NodeServices from '@effect/platform-node/NodeServices'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schedule } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, sharingScratch } from '@notrecode/cli-testing/scratch'

/** The agent answers whatever woke it: two scripted turns (a test fire and a timer wake). */
const modelScript = JSON.stringify([{ text: ['On it: the deploy check is green.'] }, { text: ['Timer wake: nothing left to do.'] }])

/** The route a person picks for a thread before a wake can run on it: no turn starts on a default. */
const route = JSON.stringify({ model: 'scripted/default', account: null, effort: null })

/** A command's non-empty output lines: what a person sees, and what the width check measures. */
const linesOf = (text: string) => text.split('\n').filter(line => line !== '')

/** Lines a person's 80-cell terminal has to wrap or cut, because the command laid them out wider than it has. */
const overWide = (text: string) => linesOf(text).filter(line => presentation.cellWidth(line) > 80)

describe('notre wake / notre triggers', () => {
  it.live(
    'wake a thread on a timer, a PR, a script and a webhook; list, dry-run, fire, run and read the history',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        yield* dir.writeFile(`${dir.root}/script.json`, modelScript)
        const env = { NOTRECODE_SCRIPTED_MODEL: `${dir.root}/script.json`, NOTRECODE_SECRET_GH_HOOK: 'unused-in-this-test' }
        const transcript: Array<string> = []
        const notre = (...args: ReadonlyArray<string>) =>
          Effect.tap(runCliIn({ home: dir.home, project: dir.project, args, env }), result =>
            Effect.sync(() =>
              transcript.push(
                `$ notre ${args.map(arg => (/\s/.test(arg) ? `'${arg}'` : arg)).join(' ')}\n${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n`}`,
              ),
            ),
          )

        const created = yield* notre('threads', 'new', 'deploy watch')
        assert.isTrue(created.success, created.output)
        const thread = /[0-9a-f-]{36}/.exec(created.stdout)?.[0] ?? ''
        assert.isTrue((yield* notre('config', 'set', 'agent-loop.modelRoute', route, '--thread', thread)).success)

        const timer = yield* notre('wake', thread, 'on', 'timer', '30m', '--message', 'Check the deploy.')
        assert.isTrue(timer.success, timer.output)
        assert.match(timer.stdout, /^✓ created trigger trg_\w+$/m)
        assert.match(timer.stdout, /^source\s+timer · after 30 minutes \(once\)$/m)
        assert.match(timer.stdout, new RegExp(`^wakes\\s+${thread}$`, 'm'))
        assert.match(timer.stdout, /^next\s+notre triggers history trg_\w+$/m)
        const timerId = /(trg_\w+)/.exec(timer.stdout)?.[1] ?? ''

        const pr = yield* notre('wake', thread, 'on', 'pr', 'astahmer/notrecode#12', '--event', 'merged')
        assert.match(pr.stdout, /^source\s+github\.pr · Pull request astahmer\/notrecode#12 merged \(once\)$/m)
        const checks = yield* notre('wake', thread, 'on', 'script', './check.sh')
        assert.match(checks.stdout, /^source\s+script · script \.\/check\.sh$/m)
        const hook = yield* notre('wake', thread, 'on', 'webhook', 'github', '--secret', 'secret:GH_HOOK', '--event', 'pull_request.closed')
        assert.match(hook.stdout, /^deliveries\s+POST <notre serve address>\/hooks\/trg_/m)

        const invalid = yield* notre('wake', thread, 'on', 'pr', 'notrecode#12')
        assert.isFalse(invalid.success)
        assert.match(invalid.failure?.message ?? '', /owner\/repo#number/)
        assert.match(invalid.failure?.hint ?? '', /astahmer\/notrecode#12/, 'the error says how to fix it')

        const listed = yield* notre('triggers', 'list')
        assert.lengthOf(listed.stdout.trim().split('\n'), 5, 'a header and one row per trigger')
        assert.match(listed.stdout, /^ID\s+STATE\s+SOURCE\s+RUNS\s+WHAT RUNS IT$/m)

        const dry = yield* notre('triggers', 'run-now', timerId, '--dry-run')
        assert.match(dry.stdout, /^dryRun · trg_\w+ · would run on timer: test fire$/m)
        const fired = yield* notre('triggers', 'run-now', timerId, '--summary', 'manual check')
        assert.match(fired.stdout, /^fired · trg_\w+ · timer: manual check$/m)

        const quick = yield* notre('wake', thread, 'on', 'timer', '200ms', '--message', 'Second look.')
        const quickId = /(trg_\w+)/.exec(quick.stdout)?.[1] ?? ''
        const supervisor = yield* startCli({ home: dir.home, project: dir.project, args: ['triggers', 'run'], env })
        const fireLine = yield* supervisor.nextLine
        // The fire above only started the agent's turn: that one-shot command, like `notre wake`, exits mid-turn, and only a
        // process that recovers runs (this supervisor; a narrowed read never does) finishes it. Keep the supervisor up until
        // a read sees the answer, instead of racing its exit on a slow machine.
        yield* runCliIn({ home: dir.home, project: dir.project, args: ['threads', 'messages', thread], env }).pipe(
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: result => /On it: the deploy check is green\./u.test(result.output) }),
          Effect.timeout('10 seconds'),
        )
        yield* supervisor.stop
        transcript.push(`$ notre triggers run   # Ctrl-C after the first fire\n${fireLine}\n`)
        assert.match(fireLine, new RegExp(`✓ fired ${quickId} · timer: 200 ms elapsed`))

        const history = yield* notre('triggers', 'history')
        assert.match(history.stdout, /^RAN\s+OUTCOME\s+TRIGGER\s+WHY$/m)
        assert.match(history.stdout, /fired/)
        const messages = yield* notre('threads', 'messages', thread)
        assert.match(messages.output, /automation:trigger:trg_\w+\tCheck the deploy\./, 'the wake message is posted by the trigger')
        assert.match(messages.output, /On it: the deploy check is green\./, 'and the agent answered it')
        const sources = yield* notre('triggers', 'sources')
        assert.match(sources.stdout, /^SOURCE\s+WHAT RUNS IT$/m)
        assert.match(sources.stdout, /^timer {2,}\S/m)
        assert.match(sources.stdout, /^github\.pr {2,}\S/m)

        const ids = [...new Set(transcript.join('\n').match(/trg_\w{8}/g) ?? [])]
        yield* recordOutput({
          directory: 'plugins/triggers/artifacts',
          name: 'wake',
          command: '# one session: wake a thread on a timer, a PR, a script and a webhook; list, dry-run, fire, run the supervisor, read the history',
          text: transcript.join('\n'),
          replace: [[thread, '<thread>'], ...ids.map((id, index): readonly [string, string] => [id, `<trigger-${index + 1}>`]), [dir.root, '<tmp>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each command boots the CLI runtime in-process; the last ones run scripted agent turns.
    30_000,
  )

  it.live(
    'the REPL runs the trigger supervisor while it is open: a due timer wakes the thread without notre serve',
    () =>
      Effect.gen(function* () {
        const dir = yield* scratch
        yield* dir.writeFile(`${dir.root}/script.json`, modelScript)
        const env = { NOTRECODE_SCRIPTED_MODEL: `${dir.root}/script.json` }
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dir.home, project: dir.project, args, env })
        const thread = /[0-9a-f-]{36}/.exec((yield* notre('threads', 'new', 'repl wake')).stdout)?.[0] ?? ''
        yield* notre('config', 'set', 'agent-loop.modelRoute', route, '--thread', thread)
        const timer = yield* notre('wake', thread, 'on', 'timer', '1ms', '--message', 'Wake from the REPL.')
        const id = /(trg_\w+)/.exec(timer.stdout)?.[1] ?? ''
        // A REPL that stays open (no input yet); nothing else supervises.
        const repl = yield* startCli({ home: dir.home, project: dir.project, args: ['repl', '--resume', thread], env, keepOpen: true })
        // Another invocation reads the shared history until the REPL's supervisor recorded the fire.
        const fired = yield* notre('triggers', 'history', id).pipe(
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: result => /fired {2,}trg_\w+ {2,}timer: /u.test(result.stdout) }),
          Effect.timeout('10 seconds'),
        )
        yield* repl.stop
        assert.match(fired.stdout, new RegExp(`fired {2,}${id} {2,}timer: `))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the CLI runtime for the REPL and for each history read.
    20_000,
  )

  /**
   * The group's screens at the width a person has: `80` is what the CLI lays a table out at when nothing asked for a
   * terminal (a pipe, CI), and what this harness's terminal reports. A list is a header and its rows, a value is never a
   * tab, and an empty history is one empty state naming the one command that fills it.
   */
  it.live(
    'the trigger and shared-draft screens fit 80 columns: a table under a header, one empty state, no tabs',
    () =>
      Effect.gen(function* () {
        const dir = yield* sharingScratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dir.home, project: dir.project, args })
        const created = yield* notre('threads', 'new', 'column check')
        const thread = /[0-9a-f-]{36}/.exec(created.stdout)?.[0] ?? ''
        yield* notre('config', 'set', 'agent-loop.modelRoute', route, '--thread', thread)
        const woke = yield* notre('wake', thread, 'on', 'timer', '30m', '--message', 'Check the deploy.')
        const trigger = /(trg_\w+)/.exec(woke.stdout)?.[1] ?? ''
        assert.notStrictEqual(trigger, '', woke.output)

        const sources = yield* notre('triggers', 'sources')
        assert.match(sources.stdout, /^SOURCE\s+WHAT RUNS IT$/m)
        assert.notMatch(sources.stdout, /\t/u, 'a value is never separated by a tab')
        assert.deepStrictEqual(overWide(sources.stdout), [], 'every source description fits the terminal it is drawn for')
        assert.isAtLeast(linesOf(sources.stdout).length, 3)

        const listed = yield* notre('triggers', 'list')
        assert.match(listed.stdout, /^ID\s+STATE\s+SOURCE\s+RUNS\s+WHAT RUNS IT$/m)
        assert.deepStrictEqual(overWide(listed.stdout), [])

        // The trigger was created and never fired: the history is empty, and says what would fill it.
        const empty = yield* notre('triggers', 'history', trigger)
        assert.strictEqual(empty.stdout, `nothing has run yet; next: notre triggers run-now ${trigger} --dry-run\n`)

        const draft = yield* notre('drafts', 'create', '--title', 'Release notes', '--text', 'Ship the release notes.\n')
        assert.isTrue(draft.success, draft.output)
        const draftId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u.exec(draft.stdout)?.[0] ?? ''
        assert.notStrictEqual(draftId, '', draft.output)

        const listed2 = yield* notre('drafts', 'list')
        assert.match(listed2.stdout, /^DRAFT\s+EDITORS\s+UPDATED$/m)
        assert.match(listed2.stdout, /^Release notes\s+\S+\s+\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/m)
        assert.notMatch(listed2.stdout, /\t/u)
        assert.deepStrictEqual(overWide(listed2.stdout), [])

        // A watch is a stream: one line per event, the log position first, so a reconnecting reader can resume from it.
        const watch = yield* startCli({ home: dir.home, project: dir.project, args: ['drafts', 'watch', draftId] })
        const first = yield* watch.nextLine
        yield* watch.stop
        assert.match(first, /^\d+ · snapshot · Release notes · \d+ characters$/u)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Five commands, each booting the CLI runtime (config, SQLite, plugin manifest), and one watch stream.
    30_000,
  )
})
