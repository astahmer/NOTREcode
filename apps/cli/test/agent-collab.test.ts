import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

/** Ids, dids and times differ per run; the recording keeps their shape only. */
const stable = (text: string) =>
  text
    .replace(/did:key:z[1-9A-HJ-NP-Za-km-z]+/gu, 'did:key:z6Mk…')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\s?[AP]M)?\b/gu, '<time>')
    .replace(/\bb:[0-9a-z]{4,5}\b/gu, 'b:<item>')

describe('notre agents send / notre tasks', () => {
  it.live(
    'a message with its delivery state, an unknown recipient refused, and a task from publish to a verified completion: one recorded session',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result: CliResult = yield* runCliIn({ home: dirs.home, project: dirs.project, args })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.map(arg => (arg.includes(' ') || arg.includes('{') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })

        const sent = yield* notre(['agents', 'send', 'agent:default', '--body', 'Check the build when you can.', '--wake', 'false'])
        assert.isTrue(sent.success, sent.output)
        assert.match(sent.stdout, /^message (\S+) to agent:default: delivered/u)
        const mailId = /^message (\S+) /u.exec(sent.stdout)?.[1] ?? assert.fail(sent.output)
        yield* notre(['agents', 'read', '--box', 'all'])
        const shown = yield* notre(['agents', 'mail', mailId])
        assert.include(shown.stdout, 'from local to agent:default: delivered')
        const unknown = yield* notre(['agents', 'send', 'agent:nobody', '--body', 'hello'])
        assert.isFalse(unknown.success)
        assert.include(unknown.failure?.hint ?? '', 'agents.list')

        assert.isTrue((yield* notre(['plugins', 'enable', 'backlog'])).success)
        assert.isTrue((yield* notre(['plugins', 'enable', 'task-collab'])).success)
        const created = yield* notre(['backlog', 'create', '--title', 'Ship the parser', '--json'])
        const item = /"id":\s*"([0-9a-z]{4,5})"/u.exec(created.stdout)?.[1] ?? assert.fail(created.output)
        // The item's JSON carries timestamps; the recording keeps the command and the id only.
        transcript.splice(-1, 1, `$ notre backlog create --title 'Ship the parser' --json\n{ "id": "<item>", "title": "Ship the parser", … }\n`)
        const published = yield* notre(['tasks', 'publish', item, '--verification', JSON.stringify({ _tag: 'Command', command: 'test -e verified.flag' })])
        assert.isTrue(published.success, published.output)
        yield* notre(['tasks', 'claim', item])
        const contributed = yield* notre(['tasks', 'contribute', item, '--summary', 'parser written', '--ref', 'src/parser.ts'])
        assert.include(contributed.stdout, 'signed by did:key:')
        const failed = yield* notre(['tasks', 'verify', item])
        assert.include(failed.stdout, 'verification 1 of b:')
        assert.include(failed.stdout, ': failed')
        yield* dirs.writeFile(dirs.file('verified.flag'), 'ok\n')
        const passed = yield* notre(['tasks', 'verify', item])
        assert.include(passed.stdout, ': passed')
        yield* notre(['tasks', 'receipts', item])
        const listed = yield* notre(['tasks', 'list'])
        assert.include(listed.stdout, 'completed')

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'agents-send-tasks-session',
          command:
            'notre agents send … / notre tasks … (one session: a message and its state, a refusal, a task published, claimed, contributed, verified failing then passing)',
          text: stable(transcript.join('\n')),
          replace: [
            [dirs.root, '<tmp>'],
            [` ${item}`, ' <item>'],
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Each of the ~15 commands boots a runtime (config, SQLite) on a temp home.
    60_000,
  )
})
